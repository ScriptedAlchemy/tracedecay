---
name: bramblewick-blender
description: Export and edit Bramblewick characters, clothing, boats, buildings, and terrain from the TraceDecay dashboard in headless Blender. Use for part inspection, model geometry and material changes, GLB round trips, or harbor bridge clearance.
---

# Bramblewick Blender

## Build the playable assets

For buildings, interiors and their surroundings, start with the packed Blender scene or the pinned CC0 source libraries. Follow the authoring and rebuild guide at `dashboard/scripts/bramblewick-blender/README.md` in the TraceDecay repository. Run the Blender generators with automatic script execution disabled. Keep the editable scene and record the license, input hashes, game revision and export digest.

Check the [runtime loader](../../../dashboard/src/workspaces/agents/squad/village/interiors.ts) before editing a building. The game loads three kits from `dashboard/src/workspaces/agents/squad/village/interiors`:

| Kit | Generator in `dashboard/scripts/bramblewick-blender` | Used for |
| --- | --- | --- |
| `streets.glb.gz` | `streets.py` and `house.py`, joined by `porches.py` | Six building styles, with file studies built into the front |
| `workshop.glb.gz` | `workshop.py` | The room of a selected declaration |
| `gate.glb.gz` | `gate.py` | The town gate of each project |

`house.glb.gz` and `garden.glb.gz` in the same directory are intermediate exports. The game doesn't load them. Characters, boats, bridges, neighbourhood gates and other procedural models belong to the TypeScript builders in `dashboard/src/workspaces/agents/squad/village`. `bramblewickPresets.ts` lists those builders for export and owns no geometry of its own.

Edit the owning generator, reimport its GLB, check the intended player and cutaway cameras, then run `pack.py` and the geometry tests in the guide. The guide lists the Blender version for each step. `porches.py` uses a different one. Preserve the street kit's six named roots, their `<style>_studies` nodes, embedded textures, ground plane and vertex colors. Preserve the town gate's named parts and keep its passage clear. The game owns all checkout identities, room labels, analysis, picking and travel.

Use [verify-bramblewick](../verify-bramblewick/SKILL.md) for installed regression checks and [navigate-bramblewick](../navigate-bramblewick/SKILL.md) for a walkthrough in T3 Code on real working files. Compare neighboring files with the same extension and different verified declarations or operations. Check that those differences are visible from the street.

Enter each changed building on foot, select a real declaration, inspect its source and walk back. Compare the overview at the same scale and location. Confirm that the same building and gate persist through Map, Walk, entry and return. Record any difference between views, missing graph evidence and limited support. Keep asset inspection, automated fixtures and installed gameplay results separate.

## Build a Blender Asset Library

From `dashboard`, set `BUILD` to a directory outside the checkout. Both output directories must be new.

```sh
node scripts/bramblewick-blender/catalog.cjs collection "$BUILD/Bramblewick"
"${BLENDER_BIN:-blender}" --background --factory-startup --disable-autoexec --python-exit-code 1 \
  --python scripts/bramblewick-blender/asset_library.py -- "$BUILD/Blender" "$BUILD/Bramblewick"
```

Blender renders the asset thumbnails. `collection.json` marks each model as installed, intermediate or a preset. Editing the library doesn't change the game. Follow the [asset library guide](../../../dashboard/scripts/bramblewick-blender/README.md#browse-the-models-in-blender).

## Export a game-built model

Run the catalog in the checkout you intend to edit, from `dashboard`, with the dashboard dependencies and Playwright Chromium installed. The export uses the builders in that checkout, including local edits. Record the revision and relevant edits with results. Use a fresh job ID for each export.

```sh
node scripts/bramblewick-blender/catalog.cjs list
node scripts/bramblewick-blender/catalog.cjs rabbit rabbit-source 42
node scripts/bramblewick-blender/catalog.cjs spring-traveller operator-feather 42 feather
node scripts/bramblewick-blender/catalog.cjs building-facades cottage-study 42 cottage_studies
node scripts/bramblewick-blender/catalog.cjs spring-bridge bridge-deck 17 deck
node scripts/bramblewick-blender/catalog.cjs operation-await holding-glass
node scripts/bramblewick-blender/catalog.cjs gate docs-gate --path docs --files 730
node scripts/bramblewick-blender/catalog.cjs mill mill-source --stage 3 --wear 2
```

Use the displayed model IDs. Exports accept an optional seed and part selector. A part selector is an exact unique name or an ID from the export's `source.json`. Part IDs depend on the seed, variant, and builder order. For presets that support them, pass `--stage`, `--wear`, `--verified`, `--path`, or `--files` to export the desired variant. Other presets ignore these options.

## Inspect and edit

Use the local Bramblewick Blender MCP tools. Exported and derived jobs are stored under `~/.local/share/bramblewick-blender/jobs`. To use another directory, set `BRAMBLEWICK_JOBS_DIR` to the same path for the catalog, the MCP server and the smoke test.

1. Call `inspect_model` with the export job ID. Pass `render: true` for front and back PNGs. The new job contains an editable `model.blend`, a GLB, and `parts.json`.
2. Use `find_parts` on the inspection job. Choose an exact part ID, especially when names repeat. Select a group for a proportion change, or a mesh for tint and sculpt edits.
3. Pass the source job ID and edits such as `{"part":"ears","scale":[1,1,1.12],"degrees":[0,4,0]}` to `edit_model`. Offsets use parent-space Blender XYZ. Scale and rotation use local axes. A sculpt uses mesh-local `center`, `radius`, and `delta`, with displacement falling smoothly to zero at the radius. Tint uses `#RRGGBB`. Packed buildings take their color from vertex paint and refuse a tint, so change the generator that paints them. Check the local bounds before choosing a brush center and inspect adjoining meshes for gaps. Use the returned job ID for successive edits.
4. Run `node scripts/bramblewick-blender/catalog.cjs verify JOB` for both exports. Compare `three.json` by part ID, parent ID, transforms, tint, and bounds. Blender uses Z up and Three.js uses Y up. Check the PNGs for clipping and detached joints.

The exported GLB captures one pose. For a game change, carry the checked dimensions or materials into the owning builder, re-export, and exercise the animation and shading in the game. A GLB load checks the asset round trip.

## Check bridge clearance

Run `node scripts/bramblewick-blender/catalog.cjs crossing harbor-source 17` and call `check_crossing` with that job ID. Check `passed`, `collisions`, and `max_error`. Repeat with `lift: 1.5` and confirm that it reports collisions. The check samples both legs of one PR boat's route and raycasts the observatory walking line against the exported bridge. When changing other vessel designs or movement, run `node_modules/.bin/vitest run coast.test.ts harborContinuity.test.ts` from `dashboard`.

## Local setup

From the repository root, install the export dependencies:

```sh
pnpm --dir dashboard install --frozen-lockfile
pnpm --dir dashboard exec playwright install chromium
```

On Linux, add `--with-deps` if Chromium's system libraries are missing. Use Blender 5.2 with glTF and Cycles. From `dashboard`, create a Python 3.13 virtual environment outside the checkout:

```sh
python3 -m venv "$BUILD/venv"
"$BUILD/venv/bin/pip" install -r scripts/bramblewick-blender/requirements.txt
```

Configure a local stdio MCP server using the environment's Python executable with the checkout's `dashboard/scripts/bramblewick-blender/agent.py` as its argument. Set `BLENDER_BIN` if Blender is outside your PATH or the default macOS application location.

From `dashboard`, run the smoke test on a full seed 42 rabbit export and a crossing export. Use fresh job IDs so that both exports match the current builders.

```sh
node scripts/bramblewick-blender/catalog.cjs rabbit rabbit-source 42
node scripts/bramblewick-blender/catalog.cjs crossing harbor-source 17
"$BUILD/venv/bin/python" scripts/bramblewick-blender/smoke.py rabbit-source harbor-source
```

The smoke test edits a temporary copy, reopens the Blend file, reloads the GLB in Three.js and checks the boat with and without a lift. The `bramblewick-blender.yml` workflow runs the same exports and smoke test.
