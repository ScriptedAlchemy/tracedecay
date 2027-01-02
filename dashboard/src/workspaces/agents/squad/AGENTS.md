# Bramblewick world geometry

Use these rules when changing the playable world. They describe the target
behavior. Verify what the current build supports before reporting coverage.

## Delegation

Never assign visual work to a Seed model, including Doubao Seed. This covers
design, layout, rendering code, animation, Blender assets, image capture and
visual review. Check the resolved model before delegating, including aliases
and fallbacks. Pass this rule to every subagent. Split mixed tasks first.
Seed models may handle only the clearly nonvisual part.

## Generate one connected world

- Build one continuous landmass across the authorized registry. A project is
  a region. Connect regions on foot without scene swaps. Give each checkout
  a distinct address even when paths or branch names match. A multi-repository
  project can have a non-Git root. Keep every surveyed address reachable with
  no active agents, including files with no known edges.
- Ownership anchors geography. A package or application forms a district, a
  folder forms a street or courtyard, and one file gets one addressed building.
  A folder is never a building and holds no lot. It is entered on foot, through
  a gate over its first lane. A large file can grow connected wings. Keep tests and generated files with
  their owners. Civic landmarks provide access to services across the world.
- Derive layout from the real hierarchy and verified module and symbol graph.
  Use file counts to allocate land and raise hills, and bounded declaration
  counts to size buildings. Directory depth never raises the ground. Use verified relationships
  to place connections and ports between owners. Coupling can suggest a move.
  Only a confirmed move changes the address.
  A filename alone cannot establish an entry point, generated file or role.
- Keep the checkout and path stable across camera, page and detail changes.
  Identify declarations in their revision and enclosing scope. Line numbers
  locate source but shift during edits. Mark uncertain rename matches. Update
  affected interiors and dependencies without reshuffling unrelated streets.
- Stream nearby detail and group distant buildings. Zoom, search and travel
  must resolve to the same addresses. Load more entries as the walker
  approaches a survey boundary. Never recycle doors for unrelated files,
  split projects into isolated islands or hard-code an example repository.

## Project the same geometry at every scale

- Derive overview, streets, collision, picking and guidance from one plan of
  foundations, doorways, path segments, terrain heights and watercourses.
  Project that plan through the camera. Matching labels alone is insufficient.
  If three gates line a street, keep them in that order on the map. A bridge
  must span the same channel and land on the same banks in both views.
- Use the playable survey and graph adapters in
  `dashboard/src/workspaces/agents/squad/village`. Check `useWorldMap` and
  `worldMap` for admitted relations and `CoastalWalk` for mounted travel.
  Resolve each endpoint to its deepest visible owner. Preserve direction,
  relation kind, authority and exact endpoints when bundling links.
  For example, an import from a file in one package to a second package
  connects their ports. Removing that import removes its link. Keep both
  buildings and pedestrian access unless their ownership also changed.
- Draw walkable streets, stairs and bridges for access. Show static dependencies
  as inspectable conduits. Show execution only from a selected recording.
  Grade road wear by observed traversals. The current thresholds are rural
  path (0–2), worn track (3–7), cobbled road (8–23) and busy avenue (24+).
  Traffic does not establish a dependency or prove that code ran.
  Keep unresolved references at their verified source, with no invented target.
  Show partial coverage and withhold stale directions. Distinguish unreachable
  from selected roots, unobserved in a run and unanalyzed. Quiet streets
  cannot establish that code is dead. Attach diagnostics to their source,
  revision and assumptions.
- Give each file a symbol directory. Generate rooms for supported declarations,
  including nested and anonymous ones. Group operations into basic blocks with
  input ports, branches, dispatch, loops, state access, suspension and exits
  where analysis establishes them. Separate the definition from each invocation.
  Show missing analysis or external source at the boundary. Never infer behavior
  from a name or use a hand-built example as a generic interior.
- Mark suggested moves and PR changes as previews. Leave
  the actual building in place. A federation gateway represents the selected
  host, artifact and exposure. A proposal ship represents a proposed change.

## Show real work

- The operator is a persistent character. Every other resident represents an
  actual agent thread. Do not populate empty streets with shopkeepers or
  simulated work. Replay real searches, edits, tests and subagent messages.
  Preserve concurrent operations and their owners. Distinguish requests, attempts
  and observed outcomes. Show pending approval, failure, completion, idle time
  and stale evidence separately.
- Anchor issues and requests to the work they concern. Keep the owning thread
  distinct from where work happens. Use real PRs for boats. Size boats relative
  to other open PRs using a documented measure and keep each vessel tied to
  its PR. Aim for about ten vessel types. Show decay for stale branches,
  worktrees and PRs when supported.
- Put navigation and inspection in the world. Keep the view clear of permanent
  dashboard panels. Retain accessible controls and text alternatives. Pan and
  travel with the active T3 thread. Keep movement keys scoped to focused play.
  Do not bind WASD or intercept typing in T3.

## Build and prove the playable route

- Aim for a hand-painted fantasy town with winding lanes, inland valleys,
  terraced neighborhoods and a working harbor. Author and inspect reusable
  assets in Blender. Adapt editable, licensed models. Record their source and
  license. Do not use AI-generated meshes or a separate preview renderer as
  the asset pipeline. Retire superseded tools when callers migrate. Place assets
  in the shipped scene, with walkable cobbles, varied buildings, clear signs
  and grounded vegetation. Check actual transformed meshes, including instances.
- Check tread support, slopes, railings, camera clearance, doors and resident
  spacing. Trace water from spring through falls and channel to the sea.
  Sweep the full boat and rigging through the bridge and back. Check motion
  and reduced motion. A still image cannot prove clearance or travel.
  Use the focused checks in `village/worldmap.test.ts`, `village/coast.test.ts`,
  `village/parcelClearance.test.ts`, `village/harborContinuity.test.ts` and
  `CoastalDistrict.dom.test.tsx` for the affected behavior.
- Walk by default for people and agents. Animate intermediate positions and
  turns. Allow manual interruption. Report blocked travel and retain position.
  Jump only on explicit request. Arrival never opens a file or acts on a request
  automatically. Return to the originating gate after inspection.
- Test in the installed plugin with real repositories, including a large one.
  Compare the overview and on-foot view at matching addresses. Walk from the
  coast through nested inland streets to an arbitrary file and function, inspect
  source, then return. Check keyboard and touch, thread changes and restoration.
  With a gate’s card open on a phone, verify that Walk to a subfolder and
  Return to square each respond to a tap without blocking the other.
  Exercise the agent controller with compact route results and optional
  frames or short clips. For whole-world acceptance cover active projects and
  replay real T3 Code, Rspack and Module Federation journeys. Report
  coverage gaps and measure graph reads under concurrent agent activity.

## Regression checks

| Rule | Enforcement |
| --- | --- |
| A live checkout cannot fall back to an imported index after a pending, denied or failed read. | The indexed source in `CoastalWalk` alone enables import. `CoastalDistrict.dom.test.tsx` and `Symbols.dom.test.tsx` exercise the boundary. |
| The village opens on foot where the host lists projects. Preserve resident returns. Going back from a request restores the walk or the map that the user left. | `Village` owns the initial outing and current street. `Village.dom.test.tsx` and `installedProjectTravel.test.ts` check arrival and departure. |
| The overview frames the occupied plots. Nearby residents and street gates use the same Blender exports. | `streetKit.ts` owns the six roots per world. `world.dom.test.ts` checks the camera and lifetime. `coastalStreets.test.ts` probes both sides of the street and late loads. |
| Keep the walker visible on the turn past the opposite sign. | `streetCamera` constrains the camera in the lane. `coastalStreets.test.ts` casts through the mounted signs and buildings over both turns. |
| A folded street keeps a direct route to its waiting request, and planting never hides a request sign from the map. A roof can hide the sign of a house that backs onto the lens, so the map's marker above the canvas carries that request. | `FoldedRequests` sits beside the street's pin and `coastalMap.ts` reserves its room. A neighborhood's pin stands at a waiting door on any of its streets. When pins crowd, they move to free places before single markers are drawn; a 390 by 690 px map holds twelve. `requestLandmarks.dom.test.tsx` opens the exact request by keyboard and keeps a street's cards together. `streetPlanting.test.ts` casts from the map's lens and the player's, and `requestLandmarks.test.ts` casts past the shipped buildings and roofs. |
| Show source labels only with their complete building. | `interiors` keeps the previous shell until the requested models arrive. `interiors.test.ts` checks delayed, cancelled and failed loads. |
| Retry a failed street at its original address. Keep callback signs tied to their source IDs. | `useSurvey.refresh` retains the query. `CoastalDistrict.dom.test.tsx` and `fileHouse.test.ts` check recovery, labels and picking. |
| Report imports separately from verified callers and tests. | The worker and impact schema carry explicit importer locations. `worldPlaces.test.ts` checks the source and line. |
| Prove playability in the installed host on working files. | Use the installed journey and travel checks for regressions. Record a separate live walk and compare source, scope and assets using the Blender guide. |
| Carry an active game into the next authorized thread without keeping old actions. Keep the composer usable during travel. | T3 mounts Bramblewick once in a window and passes the thread in hand as `hand`, with its tools. `installedStage.test.ts` switches threads on T3's own stage. `CoastalDistrict.dom.test.tsx` covers focus, cancellation and a newer destination. |
| Find an observed file on its actual directory page. Reject changed checkout or revision evidence. | The worker's `locate` query uses the same ordering as manual paging. `survey.test.ts` compares both routes. `threadTravel.test.ts` rejects foreign, ambiguous and stale destinations. |
| Keep a single walker and an unobstructed camera between doors. Remove the old sign before the new thread loads. | `walkCourse` follows the manual routes. `coastalStreets.test.ts` checks sight lines against the shipped meshes. `coast.test.ts` sweeps both directions through the hillside gardens. `threadTravel.test.ts` covers separate resident doors and expiry of unused graphics. |
| Give each package and folder one run of rows, its own files first, and never move a door in a retained survey. The next beta is the first release that saves positions, so this promise binds from then on. Maps of earlier development builds are planned once more. Growth uses lots and rows given up long ago, the folder's spare lots, the package's spare rows, then an annex. A departed file keeps its lot and returns to it; a rename is a new path. Present and departed paths hold at most twice the most paths ever present, and 160,000. Past that the lots gone longest are given up, never one in use. Only a repository without a saved map is planned from its files and its last 16 commits. | `districts.mjs` owns the plan for both hosts. `packageLand.test.ts` checks seeded repositories, departures and the limit; `districtPlan.test.ts` runs branch switches, stashes, a rebase and failed surveys through the Git reader. |
| Read each checkout inside a project as its own place, with its own address, revision and land. Prove it from the project’s folder on every read, never from its `.git` entry alone. Join it to its entrance by the worker’s `memberKey` and `checkoutId`, never by name. Its land is saved under that key: its path from the project’s folder, or its full path if it stands elsewhere. The saved `CheckoutMark` tells a moved or copied checkout from another repository at the same place, which gets new land. Its claim takes no quay gate. | `memberCheckouts.ts` proves and lists members for both hosts. `projectMembers.test.ts` covers each shape, links that leave, replacement and withdrawal. `projectMembersHost.test.ts` runs T3. `members.ts` maps a path to its checkout. |
| Lay a package square from the reservation its street's doors carry. Terrain, paving, walking and picking share `squareGround`. | `streetSquare.test.ts` casts onto the mounted ground and walks into the square. |
| Give each project one gate and one unbroken block of bands and side avenues, whichever project is active. A place is settled from the first census and can only gain an annex. There is no replan. | `landClaims.ts` owns the rules and `worldPlan.ts` draws them. `worldPlan.test.ts` and `landClaims.test.ts` check growth, removal, readmission and two devices over seeded registries. |
| A repository in a project has one lasting map: lots, streets and hills. Its worktrees and threads share it, so a branch keeps its doors when it merges. T3 stores it with the project, never in the worker's cache. No page shows a door before it is saved, or it carries `unkept`. The format is permanent: keep unknown fields, refuse a higher `format` or `layout` without planning or writing, and never write over a head you cannot read. A repository is known by its Git folder, then by a commit it holds, then by three in four of its files. What a shallow clone cannot tell stays unknown, and never splits or replaces a map. A copy takes over a map only once the original has certainly left the project. If that cannot be told, the copy gets a map of its own. If the search fails, nothing is saved. | `lastingMap.ts` owns the format, `mapDesk.ts` finds a repository's map, `mapRules.ts` holds the decisions, `savedMaps.ts` the storage in T3 and `dashboardLand.ts` the standalone file. `lastingMap.test.ts` checks the rules. `projectMapHost.test.ts` runs them on T3's storage: restarts, worktrees, two servers, a killed server, refused writes and an older release. |
| Every device reads one shared map. The host remembers each place; the browser saves none. A claim holds numbers only, so land of a project the viewer cannot open is an unnamed gap. | An archived project keeps its land: a worker of its own (`landWorker`) announces it, and nobody takes new land before every project has. Of two that share land from before, the one that settled first keeps it. Each project's worker is the only writer of its place in `plugin/t3/src/land.ts`. `projectLand.test.ts` runs two devices, a restart and a late project on T3's storage. |
| The standalone dashboard keeps places and lots in a per-user map file, which wins over the copy in a `--history` file. Both use reserved rows of a table every release accepts. A new table would make an earlier release refuse the whole history. | `plugin/t3/src/core/dashboardLand.ts` owns the rows. `standaloneLand.test.ts` checks the rules. `dashboardMap.test.ts` runs the command: restarts, two dashboards, unusable files, and adding or dropping `--history`. |
| A file search survives a lost survey read. When it stops, it names one reason from `routeFailures`. | `useThreadTravel.ts` retries twice. `CoastalDistrict.dom.test.tsx` covers lost, denied, missing, changed and superseded lookups. `installedWorldWalk.test.ts` drops a lookup with `lost`. |
| Side avenues repeat the coast avenue. Keep `lane` in coast coordinates and add `avenuePitch` per column. The cross street of a band joins its avenues, and the coast avenue joins the bands. | `sideAvenues.test.ts` casts onto every step, seam, creek and junction and walks between avenues on foot. |
| A project is a town. Its lot holds a gate to walk through and never a house. The project's identifier alone decides the look, and an unread fact is never shown as zero. A partial count carries a plus. On a phone, upright or on its side, no control or screen edge hides its name, its notices or the walker. | `townGate.ts` mounts `gate.glb` on the lot `gateLot` assigns. `townGate.test.ts` walks through the arch on both sides of a street, casts through the passage and checks looks, names and places. `installedProjectTravel.test.ts` checks six screen sizes and `townView.ts` fits the lens. |
| A runnel marks verified static links only. It keeps to the right of its direction, leaves the middle of the street clear and follows the walker's own floor. Links in one direction share one channel, merged on the centre line before it moves aside. | `streetRunnels.ts` lays the courses `streetPipes.ts` plans. `streetPipes.test.ts` casts onto both sides, checks corners and ramp crests, and walks the ramp. |
| A link that is withdrawn after someone follows it never moves the walker. Say so, keep the keyboard on the walk, and offer the way back on foot to the same door, step, facing and look. A pending read, another sample or a truncated one proves no withdrawal, and never hides one already found. On another street, read the original sample again, or say that the link can’t be verified. Recovery, dismissal, a completed return or a new reader clears the notice. Stopping the return does not. | `linkLanding.ts` compares readings and `CoastalWalk` keeps the landing. `linkLanding.test.ts` checks the rules. `CoastalDistrict.dom.test.tsx` withdraws, reverses, refuses and keeps a traced link, at its door and from another street. `installedLinkReturn.test.ts` commits the removal in T3 in both places and compares the drawn walker and camera before and after. |
| A stale roster withholds its agents. It never ends a walk, moves the walker or drops a surveyed street. A thread change never makes one stale: what was confirmed belongs to the stay in the place, because T3 reads for each thread through another client. Only a denied read clears the project. | `Village` and `useSurvey` ignore staleness, and `RegionLife` reads neighbors whose agents are hidden. `CoastalDistrict.dom.test.tsx` holds a walk through a reread. `RegionLife.dom.test.tsx` denies a hidden neighbor. |
| A press activates only the control it began on, even when the view changes under the finger. Each pointer is judged by its own press. Mark a card's controls with `data-subject` when the card can turn to someone else and keep its buttons. | `pressGuard.ts` covers the whole squad view. `CoastalDistrict.dom.test.tsx` checks every control that appears when a walk ends. `pressGuard.pointers.dom.test.tsx` covers several fingers, cancelled presses, keyboards and replaced controls. |
| Leave room for input while the world is built. Raise the coast one step per task and link shaders before the first draw, for the direct view and the canal's mirror. The walk is disabled until the coast stands, and nothing pressed before that is kept. A shader that fails to link is an error with its material's name. A room's lamps change every lit shader: keep the last picture, for three seconds at most, until they link, and stop waiting when the room is left. | `raiseCoast` yields between landmarks. `coastBuild.dom.test.tsx` checks one step per task, a walk closed between steps and input during the build. `world.dom.test.ts` checks both passes, the failed link and the wait. `shaderLinks.dom.test.ts` runs Three itself and fails when a frame asks for a shader that was not linked ahead, as after an upgrade. |
| Load streets as the walker approaches and release them behind, within `pageBudget`. A door keeps one key and one place. | `RegionWalk` streams and `neighborhood.ts` finds the next page. `neighborhood.dom.test.tsx` walks two projects with the step-right key alone. `installedWorldWalk.test.ts` walks from the active project through two neighbors and back on one mounted walk. The active project never changes there, so it does not prove a project switch. |
| Only files have lots and buildings. Every folder has one entrance, at the first row its files took. Folders without files share the first entrance inside them. A folder keeps its gate for good: when it gains its first own file, when it loses its last one, and when that lane empties. Its later files get a signpost on their own lane. | `districts.mjs` plans entrances for both hosts. `packageLand.test.ts` checks chains, folders of folders and folders that return. `neighbourhoodGate.test.ts` checks the pages, the walk order and clearance under every kind of gate. |
| A page describes its own neighbourhood and names the streets before and after it. A gate known only from another page is a glimpse: it can be walked to, but the arrow keys wait for the street in front of it. | `coastalDistrict.ts` builds both. `neighborhood.dom.test.tsx` walks two projects through chains and folders of folders with the step-right key alone. |
| A large neighbourhood stands on one hill, 6 to 12 units high. Its share of the checkout decides. No road climbs more than one in five. The ground is shaped once, when it is first built on, and never raised or lowered later. When a folder has grown large, the new land it builds on rises. The coast avenue, cross streets, creeks and bridges keep their level. | `raise` in `districts.mjs` and `hillProfile` in `avenue.ts`. `packageLand.test.ts` checks growth and removal. `sideAvenues.test.ts` casts onto every step of raised and level avenues. |
| The bend of a lane follows from its avenue, never from the survey, so the map and the street always agree and both banks of a creek bend alike. | `streetDistance.ts` owns the bends. Pass a tile's own avenue when you draw in its coordinates. `sideAvenues.test.ts` covers three avenues with different bends. |
| Claimed land carries a `layout` number. A rule that would move a door, a gate, a road or a height gets a new number for land claimed from then on. Claimed land keeps its own. | `landClaims.ts` numbers each run. `placementSample.test.ts` compares two whole projects with the layout they were first given. Never record that sample again after the first release that saves positions. |
| A repository inside a checkout or a plain folder has a gate on its parent's street. Walk into it when the project lists it. Otherwise say why it is closed. | `districtPlan.test.ts` covers a submodule and a folder of repositories. |
| Account for every position of a native stack. Open the admitted layers and give the reason for the others, never their branch or number. Distinguish a layer hidden by the stack display limit from a link trimmed out of its thread. Report missing links apart from missing agents, and count the links that did not fit. | `threadWork.ts` and `stackGaps.ts` own the gaps. `squad.test.ts` checks reasons, bounds and counts. `installedVillage.test.ts` opens a stack with gaps and a crowded thread in T3. |
| Bramblewick is one mount with one entry. A visit, a return, or a move between docked and full keeps one canvas, context and scene. The walker, lens and held keys go on, and no door moves. Everything read from a project belongs to one stay in it. | `useScopedState` starts each stay afresh and refuses late writes. `crossing` keeps the cleared scene while T3 withholds the project. `settling` tells the world that T3 is naming its projects afresh. `CoastalDistrict.dom.test.tsx`, `world.dom.test.ts` and `panelProjectNavigation.test.ts` check moves, returns, withdrawn projects and late replies. `installedStage.test.ts` counts the canvases, and `entries.test.ts` refuses a second entry. |
| A thread change on a mounted world is a change of props. The walker sets out for the new thread from where it stands, with its lens. A key that was already down keeps its walk, and the journey waits for its release. Only a new press ends it. The roster, the repository choice and the gates belong to the place and stay. Selection, tools and evidence belong to the thread. During a visit to another project the thread’s tools wait with their text and ask T3 for nothing. | `useThreadLeg` counts the threads, and each one is a new stay for `useScopedState`. `CoastalDistrict.dom.test.tsx` changes the thread in place, across checkouts and on the map. `hand.ts` decides where the thread in hand is, and `hand.tla.ts` checks its steps. `panelHand.test.ts` feeds the world a visit, a return and a second thread. |
| Show each kind of recorded activity with its own pose and prop. Work without a named file stays where the thread was last seen, or at home, and its label says so. | `workState.ts` maps evidence to activity and `workScene.ts` draws it. `workState.test.ts` and `workScene.test.ts` cover each kind, bursts, reduced motion, replay and several threads at one file. `installedWork.test.ts` walks to each one on T3's own store. |
| Classify a shell command by what it runs. Agents change directory, set variables, patch files inline and trim output around a test or a search. | `commandKind.ts` reads the simple commands of a script and gives up on syntax it cannot follow. A test that the script may skip, or a runner that only lists or builds, stays a command. After `&&` only setup such as `cd` or `export` keeps a test certain. `commandKind.test.ts` holds the shapes of recorded commands. |
| A search that matches several files marks their doors. The searcher stays at one place. | `searchSigns.ts` draws one sign for each door until later work is recorded. A partial history draws none, because it cannot prove which search was the latest. |
| Threads at one door keep their own places and readable labels, even when the line changes while one is still walking to it. | `residentTravel.ts` redirects the walk from its last drawn spot and `labelStack.ts` raises a covered label. `installedWork.test.ts` measures three threads and the player at one door. |
| An agent stands at the file whose edit it finished last, from the moment that edit completes. An absolute path inside the checkout proves where it was; T3 renames a thread during its first turn, so a relative path needs the checkout's history. Only an edit that cannot be read, owned or located can be newer than the last one known. A search, a read elsewhere or an unknown tool never hides it. A running edit names its file as soon as T3 does, and the card says that it is not finished. | `evidence.ts` and `toolActivity.ts` read the files, and `workPlace.ts` owns the rule. `squad.test.ts` covers a rename mid-turn, a delegate, later tools and placeholders. `agentState.tla.ts` checks the rule with a fault for each guard. `realRun.test.ts` renames a real thread during its turn and edits in a second thread and a later turn. |
| An agent that is stopped on a request needs you, whatever its calls and its run say. Each request belongs to one agent: the one T3 names, or else the thread that holds it. Use T3's words for a state, and no identifier, kind code or match label in what a person reads. | `agentState.ts` owns the state, the words, the order and the sentence of a request. Every surface asks it, also the phone's list. `agentState.test.ts` and `agentState.tla.ts` check it, and `realRun.test.ts` a real approval. |
| Whoever has waited longest is found without walking. The map turns to them when it opens and when a request arrives, until the user looks elsewhere. Watch stays with them until they are answered. | `Village` owns `showAgent` and the control that calls it. `Village.dom.test.tsx` checks the map, a walk, Watch and saved evidence. |
| A visit that the user asks for leads to the square, on the road to that project. A door left open there comes first. A move that the host makes by itself leaves the walker where it stands. | `ProjectNavigation` passes the trip as `visited`, and `CoastalWalk` takes it once. `CoastalDistrict.dom.test.tsx` and `panelProjectNavigation.test.ts` check both. |
| Following means an agent. A trip to a file has its own words and ends at the door. A file that is not there brings the nearest ones. | `useThreadTravel` tells them apart, and `FindFile.tsx` searches the survey. `CoastalDistrict.dom.test.tsx` covers a partial name, a missing file and the arrival. |
| A list from the host may be a new array on every read. Never set state from its identity. | `steadyList` in `ProjectNavigation.tsx`. `panelProjectNavigation.test.ts` mounts unsteady, empty and vanishing lists. |
| An agent stands at a declaration's bench only by proof: its latest completed edit lies inside that one declaration, and the open room has the same file digest. Several proven editors share the room, up to the three places of a doorstep. Each keeps its own spot while others come and go. An editor can walk in while the room is open. A thread with a request keeps its place and the gate. | `plugin/t3/src/residentBench.ts` reads T3's code lineage and `residentBench.test.ts` lists what it refuses. A completed edit counts while its turn still runs. T3 proves edits only for the panel's own thread and its delegates. `useSymbolBench.ts` asks again when the turn of an unproven edit ends or the open file has other bytes. A read's line range carries no file digest, so it proves no declaration. `useSymbolBench.dom.test.tsx` checks concurrent editors, `walkPeople.test.ts` their places, `world.dom.test.ts` an arrival in an open room and `workshopClearance.test.ts` the view past them. `installedWork.test.ts` keeps an editor out while its edit is in progress, and has it arrive mid-turn, leave and return on T3's own store. `realRun.test.ts` finds a real agent at its bench during its turn. |
| A change's states belong to the content shown. A file that Git calls clean is unchanged, whatever its line endings or filter. A check counts only for a commit that holds those bytes, and is read again while it shows. Test runs and reviews name no content, so they stay unknown. | `changeStages.ts` owns the rules. `changeStages.test.ts` refuses a pass from an older revision. `fileChange.test.ts` compares real repositories, clean checkouts and conflicts. |
| Accepted means that the base branch holds the change now. A local commit, an undone merge or a closed pull request does not count, and a pull request speaks only for files it changed. A person's declined edit is a rejection, never activity. | `fileChange.ts` owns `landing` and `readProposal`. `fileChange.test.ts` squashes, reverts and edits again. `squad.test.ts` follows a declined edit from T3's record to its state. |
| A pinned change hangs indoors, in the file's own workshop. Back returns to the same declaration, side and hunk. | `indoors` picks the room. `changeBoard.test.ts` frames the board at both sizes. `ChangeRoom.dom.test.tsx` covers rooms, callers and edits made while away. |
| Never replace the lines someone is reading, and keep none after access ends. | `ChangeRoom` rechecks its revision. `ChangeRoom.dom.test.tsx` covers edits, refusals and withdrawal. `installedChange.test.ts` does so in T3, with a caller and the way back. |
| The map draws the ground its pointer picks. Zooming and dragging carry the lens over hills. A narrow panel shows a smaller span and keeps the chosen one. | `coastalMap.ts` owns the lens. `mapTerrain.test.ts` checks hills and spans. `dashboard/e2e/terrain/run.ts` compares GPU pixels with picked ground across resizes and mounts, in `bramblewick-terrain.yml`. `installedTerrain.test.ts` does so in the installed plugin, with its doors and labels, when only the panel is resized and when the page is opened again. |
| The coast avenue has one unbroken beach. It is the same after a trip away, on a new canvas and in any survey order. | `shoreline.test.ts` casts across the seams. `dashboard/e2e/terrain/run.ts` follows the drawn edge of the sea past a creek mouth. |
| Every open pull request that the project lists is a boat on its fixed pier. One without a thread flies undyed cloth. An incomplete or failed list keeps the last boats and says so. | `openPullRequests.ts` owns the list and `harbor.ts` the piers. `openPullRequests.dom.test.tsx` checks both. |
| Enter a linked worktree only after a survey through T3's opaque ID proves it is that landing. The walker stays at the landing. Leave when a complete list no longer has it. | `repositorySelection.ts` finds and withdraws it. `repositorySelection.test.ts` and `CoastalDistrict.dom.test.tsx` check disappearance, partial lists and the walk back. |
| A hosted survey never lists its sibling checkouts. T3's own list adds their gates beside it. A slow, partial or failed list neither holds up the map nor removes a gate, and never reads as no worktrees. | `projectWorktrees.ts` bounds the reads. `linkedWorktrees.ts` keeps the list and `linkedWorktrees.dom.test.tsx` fails, delays and shortens it. `hostedGit.test.ts` keeps the worker inside its checkout. |
| Open another project's file or request over the world while T3 grants the place its actions. Without them, offer a visit to that project. | `place.actions` carries the grant. `RegionLife.dom.test.tsx` checks both. |
| What lies over the world is T3's: its typeface, sizes, weights, control heights, corners and colour roles, in sentence case. Write a stylesheet with the tokens of `tokens.css` alone. Text never stands on the world without a card under it. A sign painted into the scene is the world and is left alone. | `scripts/check-overlay-style.mjs` in the Repository gates, and `installedLook.test.ts`, which measures the installed plugin and keeps pictures of each state. Run `.github/tools/remote-canary/look.sh` on Linux to see a change. |
| Beside a chat the walk keeps in view only where you are with its Walk to list, Needs you and Requests, More, the movement keys and the map. Everything else is in the menu, which a street 876 px wide or more shows as a column. Mark a list row with `data-look="row"` and a pin on the map with `data-look="pin"`: they are as tall as what they name. | `Walk.tsx` owns the sign and the menu, and `walkTo.ts` the order of the Walk to list: agents that need someone, agents at work, then doors by folder. `walkTo.test.ts` checks the order and the filter. `installedLook.test.ts` counts the controls of a docked panel. |
| An agent's home is a cottage and a file's building never is, so nobody takes a home for a file. | `history.ts` gives homes their shape and `fileWorkshop` and `profileStyle` refuse a cottage for a file. `history.test.ts` checks both. |
| The map is one view that pans and zooms. It has no pages. The sea has no edge, and the sun lights all the ground a map shows. | `Village.tsx` draws no pager. `coastalScene.ts` lays the open sea under every street's strip and sizes the sun's shadow box to the map's lens. |
| The world never opens on black. The last frame stays under the canvas while its buffer is resized or its first frame is drawn, and the session keeps it for a reload. It is an image, never a second canvas. | `worldStill.ts` holds the picture and `world.ts` says when a frame can be copied. `worldStill.dom.test.ts` checks the copy, the session and a refusal of either. |
