---
name: view-bramblewick-model
description: Render and inspect Bramblewick Three.js models from the current TraceDecay checkout. Use when building, changing, comparing or showing a 3D workshop, resident, prop, landscape, or individual part.
---

# View a Bramblewick model

Run from the TraceDecay root. The command bundles the current files on every run, including uncommitted edits. It uses the dashboard dependencies and Playwright Chromium without starting T3 or a server. If dependencies are missing, run `pnpm install` at the root. For a missing browser, run `pnpm --dir dashboard exec playwright install chromium`.

```sh
node dashboard/scripts/view-bramblewick-model.mjs --list
node dashboard/scripts/view-bramblewick-model.mjs mill --stage 2 --seed 42 --verified
node dashboard/scripts/view-bramblewick-model.mjs mill --stage 2 --seed 42 --verified --part proof-lamp
node dashboard/scripts/view-bramblewick-model.mjs folder --path docs --files 730
node dashboard/scripts/view-bramblewick-model.mjs file --path crates/core/src/lib.rs
```

## Inspect and return the result

1. Read the JSON on stdout. Open `preview` and `views` with the agent's image viewer. Check silhouette, joins, floating parts, occlusion and material changes from the angled, front, side, back and top views. Check `blankViews` for edge-on or culled surfaces.
2. For a detail, use a unique name from `named` or inspect `parts` in the `manifest` for a child ID such as `0/3`. Rerun with `--part` and the same options. IDs describe that build's child order and can change with edits.
3. For a comparison, render before and after with the same seed, stage and size. Each run creates a fresh temporary directory. Use `--out` with a new directory to keep a result. Each view fits independently, so compare `dimensions` for physical size.
4. Show the relevant PNG and link the interactive `viewer` HTML using the returned absolute paths. Open the HTML locally to orbit, zoom or reset the camera. Describe what the renders show. Lighting, pose and survey inputs are staged. Check the running world separately for movement, gameplay, layout and frame time.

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

Only run trusted local fixtures. They execute in the browser and can be JS or TypeScript. See `dashboard/stories/bramblewick/bramblewickPresets.ts` for options and examples. Remove your temporary fixture when done.

After changing the viewer, run `node --test dashboard/scripts/view-bramblewick-model.test.mjs`.
