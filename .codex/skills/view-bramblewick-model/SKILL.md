---
name: view-bramblewick-model
description: List, render and inspect Bramblewick Three.js models and parts from the current TraceDecay checkout. Use for the model catalog, gallery, or when building, comparing or showing a building, character, bridge, prop, landscape or individual mesh.
---

# View a Bramblewick model

Run from the TraceDecay root. The command bundles the current files on every run, including uncommitted edits. It uses the dashboard dependencies and Playwright Chromium without starting T3 or a server. If dependencies are missing, run `pnpm install` at the root. For a missing browser, run `pnpm --dir dashboard exec playwright install chromium`.

## Find a model or part

```sh
node dashboard/scripts/view-bramblewick-model.mjs --list
node dashboard/scripts/view-bramblewick-model.mjs --list --search harbor --json
node dashboard/scripts/view-bramblewick-model.mjs --all --stage 3 --verified
node dashboard/scripts/view-bramblewick-model.mjs mill --stage 3 --parts --search wheel
node dashboard/scripts/view-bramblewick-model.mjs rabbit --parts --json
```

- Use `--list` for the current checkout's grouped IDs. Use `--all` to render every preset once and open the returned `index` locally. The gallery filters by category, model and named part. Keep the gallery folder together because its viewers share one script. Add `--search` to either command to limit models by category, ID or title.
- Use `MODEL --parts` to enumerate the actual groups and meshes, including unnamed and hidden pieces, before batching. Filter by name, hierarchy, geometry, tint or ID with `--search`. Use `--json` for automation. IDs follow child order, so keep the same options and list again after edits.
- For a visual search, open a model, double-click a piece, then use **Parent** to inspect its assembly or **Whole model** to reset. The part picker also reaches obscured pieces. A selected hidden part is shown in isolation.

## Render and return the result

```sh
node dashboard/scripts/view-bramblewick-model.mjs mill --stage 3 --part wheel
node dashboard/scripts/view-bramblewick-model.mjs boat-repair --part cabin
node dashboard/scripts/view-bramblewick-model.mjs observatory --stage 3 --wear 2
node dashboard/scripts/view-bramblewick-model.mjs folder --path docs --files 730
node dashboard/scripts/view-bramblewick-model.mjs file --path crates/core/src/lib.rs
```

1. Pass a unique name or an exact ID from `--parts` to `--part`. Omit it to render the whole object. Use a single-model run for a standalone offline viewer.
2. Read the JSON on stdout. Open `preview` and `views` with the agent's image viewer. Check the silhouette, joins, occlusion, floating parts and materials. Check `blankViews` for edge-on or culled surfaces.
3. For comparisons, keep the same seed, stage, wear and size. Each view fits independently, so compare `dimensions` for physical size. Each run gets a fresh temporary directory unless you specify a new one with `--out`.
4. Show the relevant PNG and link the interactive `viewer` or gallery `index` using the returned absolute paths. Lighting, pose and survey inputs are staged. Check movement, layout and frame time in the running world separately.

## Render a builder without a preset

Create a temporary local fixture alongside the source in `dashboard/src/workspaces/agents/squad/village/`. Import the real builder and add its output to the supplied Three.js group. For example, save this as a fresh `boat.preview.js` there.

```js
import { riverboat } from './crafts.ts';

export default function build(root, { seed }) {
  riverboat(root, 'open', seed).name = 'ferry';
}
```

```sh
node dashboard/scripts/view-bramblewick-model.mjs dashboard/src/workspaces/agents/squad/village/boat.preview.js --part ferry
```

Run only trusted JS or TypeScript fixtures. They accept the same part commands. Remove temporary fixtures when done.

When adding a reusable model, register its real builder with `add` in `dashboard/stories/bramblewick/bramblewickPresets.ts` so it appears in both listing and gallery. Give meaningful Three.js groups a `name` to make them searchable. Child IDs are automatic.

After changing the viewer, run `node --test dashboard/scripts/view-bramblewick-model.test.mjs`.
