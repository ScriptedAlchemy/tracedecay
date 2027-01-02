---
name: navigate-bramblewick
description: Walk Bramblewick in TraceDecay or T3 Code, find a real repository file, enter a function room, follow a verified call and retrace it, or investigate movement between project streets. Use for guided tours, reproductions and gameplay inspection.
---

# Walk a repository

Start with a question the route should answer. For example, can I get from a road to a specific caller, inspect a callee and walk out at the same door? For a repeatable installed fixture or a missing live prerequisite use [verify-bramblewick](../verify-bramblewick/SKILL.md). Keep the two results separate.

## Choose the world

1. Read the squad instructions under `dashboard/src/workspaces/agents/squad`. Record project ID, checkout, branch, HEAD and relevant working changes. Locate the intended declaration and call in that checkout first. For TraceDecay, run `rg -n 'function plot|parcelX' dashboard/src/workspaces/agents/squad/village/coastalDistrict.ts`. If the example has moved, choose a caller and callee you can verify at this revision.
2. Use an isolated T3 development profile with the installed plugin and access to the intended checkout. Read `$T3_ROOT/.agents/skills/test-t3-app/SKILL.md`. Reuse this task's healthy development server or run `vp run dev` from the paired T3 root and use its printed ports and pairing URL. Keep the worktree’s isolated `.t3` state. Confirm the intended plugin release is active before proceeding. Open **Bramblewick** from the project's sidebar menu. With a thread open it docks beside the chat and offers that thread's **Tools**. **Full view** and **Dock** change its size, **Visit project** travels and **Return** comes back. All of them move the same world. Verify the selected project before opening a file. Standalone `/agents` uses retained observations and has different host capabilities.
3. Wait for a rendered world and usable controls. Check WebGL 2 if the scene is blank. Map can still work independently. If the walk is already open, keep it. Otherwise choose **Village** then **Walk**.

## Walk to the door

- Focus **Walk Bramblewick**. At Market square choose **Village footpath** or press Left or Right. Hold Up to advance, release, then hold Down to retrace. Release keys on failure too. Touch users hold the on-screen arrows. Drag to look around. Check the sign, road and gate at each turn.
- For a known address use **Find file**, enter the repository-relative **Project file path** and choose **Walk to file**. For a manual route keep pressing Right at a gate. It walks door to door through streets, neighbourhoods and projects as they load. Files are buildings. A folder is a neighbourhood, and you walk in under its gate. The gate’s card gives the full path, counts, changes, links, agents and **Walk to** its subfolders. **Parent folder** at the guild hall walks to the enclosing folder’s gate. **Enter folder** appears only in a plain folder without Git. **Next street** appears only for indexes without permanent lots. Verify the complete file path at the gate. Record any **Go to gate** or **Return to square** shortcut.
- For a continuity check use ordinary movement. Capture departure, intermediate steps, the crossing and arrival. Follow the same road back. Compare overview and street at the same gate and water crossing. A path across a bridge alone says nothing about code dependencies.

## Check a dependency at both gates

1. Find an import in the current checkout. Check the source for type-only imports. At the importing file’s gate, open **Graph coverage** and the destination’s **Code link**. Record the coverage, exact endpoints, direction, kind and resolution of each link. A single pipe can carry an import one way and calls the other way.
2. Gold arrows point toward the imported code. When available, choose **Trace outgoing pipe** or **Trace incoming pipe** to highlight one direction, then **Show all pipes** to restore the view. The highlight shows a static relationship. Only a matching recording establishes execution.
3. Choose **Guide me to** and walk to the other gate. Check that **Imports from** at the importer corresponds to **Imported by** at the destination. Expect **Imports both ways** only when the graph shows imports in both directions. Report any gaps in the sample. A missing arrow leaves the relationship unknown.

## Read the room and return

1. At a connected file choose **Enter building** (older builds label this **Symbols**). Record the actual label. Wait for **Indexed symbols**, check path and revision, then select the exact owner and declaration. With Rspack available, try `packages/rspack/src/Compiler.ts` and `Compiler.run`. Distinguish similarly named methods.
2. Step through the operation buttons. For the TraceDecay example, open `plot` and select the **call · L…** whose operation reads `parcelX(slot)`. Several calls can share a line. Record caller, block, operation and line. Choose **Follow parcelX** only when the graph resolves it. For a resolved call across files, use **Walk to** when available to reach the callee’s building. Compare the destination to its declaration. **Inspect candidate** is tentative. Report stale, missing or denied evidence at the last verified step. Never fill a denied live read from a local index.
3. Choose **Back**. Check the same caller, block and selected operation (`aria-pressed=true`). Choose **Street** and confirm the original gate, path and keyboard focus. Retrace on foot, then use **Map overview**. Escape can close an overlay first.
4. Describe branches as possible paths. To claim execution, identify the recorded run and matching source. Where **Open recording** is offered, check the imported trace's identity and selected event. Resident history and a static call graph cannot prove which branch ran.

## Repeat on working files

For whole-world acceptance, inventory the active projects and repeat the route in each relevant checkout. Choose stops on nested inland streets as well as the waterfront. For each checkout, report separate counts for files surveyed, gates reached, rooms opened, declarations selected and operations inspected. Count an entry only when the rendered room matches the requested path and revision. Check that leaving restores the same gate. Include counts for limited, unsupported and failed reads.

Verify these source anchors against the selected revision before walking.

| Project | File and target | Question |
| --- | --- | --- |
| T3 Code | `apps/web/src/components/plugins/useProjectNavigation.ts` → `useProjectNavigation` | Which project and page does the navigation action target? |
| Rspack | `packages/rspack/src/Compiler.ts` → `Compiler.run` | Can you find the running guard and distinguish a hook dispatch from a resolved callee? |
| Module Federation | `packages/runtime-core/src/utils/load.ts` → `getRemoteEntry` | Where is a pending load reused, and which paths clear it? Use a trace to confirm any observed rejection. |

For each route record project, path, symbol, action, observed line, return address and missing evidence. If the build exposes an agent controller, replay the same route and compare its result with visible movement. Report controller availability. Under concurrent activity record read counts and latency where observable. For phone layouts keep the graph card open and test the gate and square actions separately.

## Continue into another project

Use **Projects** and walk to the named gate. Choose **Walk into …**, follow **Project street**, walk in under a folder’s gate, change doors and **Walk back to gate**. Track project and checkout alongside the road even when two files share a name. Record any camera reset, remount, route change or loss of control. **Open workspace · …** and **Visit project** explicitly open a project scope. Test them separately from walking.

Finish with a short route, expected and observed addresses, and the first divergence. Include before, during and return evidence where authorized. For request, source and decision journeys see the [feature map](../verify-bramblewick/features/README.md).
