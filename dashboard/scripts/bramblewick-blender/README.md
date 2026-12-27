# Blender assets for the playable town

Bramblewick loads three self-contained GLBs. The street kit supplies six building styles, shared by file streets and the nearby resident homes. Each building has six open study bays built into its front. A workshop holds the selected declaration. The town gate marks each project's entrance. The game mounts source labels, operation benches and controls using the current checkout and file digest. Keep repository data out of the asset files.

## Browse the models in Blender

From `dashboard`, choose a fresh output directory outside the checkout. With dashboard dependencies, Playwright Chromium and Blender installed:

```sh
node scripts/bramblewick-blender/catalog.cjs collection "$BUILD/Bramblewick"
"${BLENDER_BIN:-blender}" --background --factory-startup --disable-autoexec --python-exit-code 1 \
  --python scripts/bramblewick-blender/asset_library.py -- "$BUILD/Blender" "$BUILD/Bramblewick"
```

Add `$BUILD/Blender` under Preferences → File Paths → Asset Libraries. Drag a collection from the Asset Browser, or open a shelf `.blend` to compare models. The shelf scales its display instances to fit; the collections retain their authored units. `streets.glb.gz` contains six overlapping building variants, so each has its own preview and draggable collection under **Building facades**. Roads and paving, pipes, signs and arrows are separate shelves.

Blender renders each asset thumbnail while building the library. The artist collection requires five packed inputs. It includes the street, town gate and workshop runtime kits and the intermediate garden and house models. Pass a new directory to `collection`. If generation fails, rerun the command with the same destination.

`collection.json` distinguishes installed models from intermediate exports and example presets. A preset is one pose at the recorded defaults, not evidence of a real file, request or PR. Identical exports share a file; alternate preset IDs are searchable Blender tags. Keep the original source and license with any external collection. Editing a shelf does not update the game.

## Export a model or part

Install the dashboard dependencies with `pnpm --dir dashboard install --frozen-lockfile` from the repository root. Install Chromium with `pnpm --dir dashboard exec playwright install chromium`. On Linux, use `--with-deps` if the Chromium system dependencies are missing. Use Blender 5.2 with glTF and Cycles, from [blender.org](https://download.blender.org/release/Blender5.2/). The Linux archive runs where it is unpacked. Set `BLENDER_BIN` to its executable unless `blender` is on your PATH or in the default macOS application location.

The typed tools run on Python 3.13 locally and 3.15 in CI. Debian and Ubuntu package its `venv` module separately as `python3-venv`. From `dashboard`:

```sh
python3 -m venv "$BUILD/venv"
"$BUILD/venv/bin/pip" install -r scripts/bramblewick-blender/requirements.txt
```

`BUILD` is a directory of your choice outside the checkout.

From `dashboard`, give each export a fresh job ID.

```sh
node scripts/bramblewick-blender/catalog.cjs list
node scripts/bramblewick-blender/catalog.cjs spring-traveller operator-feather 42 feather
node scripts/bramblewick-blender/catalog.cjs mill mill-lamp 43 proof-lamp --stage 2 --wear 1 --verified
node scripts/bramblewick-blender/catalog.cjs building-facades cottage-study 42 cottage_studies
node scripts/bramblewick-blender/catalog.cjs spring-bridge bridge-deck 17 deck
node scripts/bramblewick-blender/catalog.cjs crossing harbor-source 17
node scripts/bramblewick-blender/catalog.cjs verify bridge-deck
```

Set `BRAMBLEWICK_JOBS_DIR` to use a disposable jobs directory. Omit the part to export the whole model. Use the IDs in `source.json` to distinguish parts with repeated names. Isolated exports keep the named ancestor pivots and omit siblings. `three.json` marks ancestors retained only for their transforms with `pivotOnly`. Packed buildings have fixed geometry. They take their colors from vertex paint, so `edit_model` refuses to tint them. Change a color in the generator that paints it. Use a seeded procedural building such as the mill to inspect growth and weathering variants.

Run `agent.py` with the virtual environment's Python as a local stdio MCP server. Call `inspect_model` for an editable Blend file, use `find_parts` to resolve a part, and call `edit_model` to create an independent edit job. Run `catalog.cjs verify` on the edit job to reload the GLB in Three.js. Compare part IDs, parent IDs, bounds, transforms and materials. Call `check_crossing` with the crossing job and repeat with a 1.5-unit lift to confirm that the sweep detects a collision.

### Check an edit in both runtimes

From `dashboard`, use fresh job IDs and the same jobs directory for all three commands.

```sh
node scripts/bramblewick-blender/catalog.cjs rabbit rabbit-source 42
node scripts/bramblewick-blender/catalog.cjs crossing harbor-check 17
"$BUILD/venv/bin/python" scripts/bramblewick-blender/smoke.py rabbit-source harbor-check
```

The check edits `ear-shell-left` in a temporary job, reopens the Blend file and loads both GLBs in Three.js. It checks the sculpt, tint, scale and parent relationships. The boat must clear the bridge on both legs and collide when raised by 1.5 units.

## Editable inputs

The original Blender files are [CC0](https://creativecommons.org/publicdomain/zero/1.0/). Download and extract the listed files into one directory, and rename each to its **Local input** name. The generators verify their SHA-256 digests before loading anything from a library. Use Blender with automatic script execution disabled.

| Author and source | Extracted file | Local input | Adaptation |
| --- | --- | --- | --- |
| Daniel Andersson, [Medieval House Pack](https://opengameart.org/content/medieval-house-pack) | House1Upload.blend | 75519.blend | Library |
| Daniel Andersson, same pack | House2_1Upload.blend | 75861.blend | Orchard cottage |
| Daniel Andersson, same pack | House3Upload.blend | 75862.blend | Observatory |
| Daniel Andersson, same pack | House4Upload.blend | 75864.blend | Glasshouse |
| Daniel Andersson, [Medieval Blacksmith](https://opengameart.org/content/medieval-blacksmith) | Blacksmith1Upload.blend | 75729.blend | Forge |
| Daniel Andersson, [Medieval Waterpowered Sawmill](https://opengameart.org/content/medieval-waterpowered-sawmill) | WaterPoweredSawmillUpload.blend | 75340.blend | Mill |
| AnyRPG, [Medieval Medium House Interior](https://opengameart.org/content/medieval-medium-house-interior) | Medium house | housemedium.blend | Open-front file house |
| AnyRPG, [Medieval Tavern Interior](https://opengameart.org/content/medieval-tavern-interior) | Tavern | medievaltavern.blend | Function workshop |
| AnyRPG, [Medieval Doors Interiors](https://opengameart.org/content/medieval-doors-interiors) | Doors | medievaldoors.blend | Frames and entry details |
| AnyRPG, [Medieval Windows Interiors](https://opengameart.org/content/medieval-windows-interiors) | Windows | medievalwindows.blend | Glazing and trim |

The file house is an intermediate Blender export. The final street pass in `porches.py` cuts the enclosed lower frontage from each street shell, preserving its upper storeys and roof. It fits the study bays, arched door, stairs, planters and timber framing from the file house into that opening. The six styles share one study mesh and the street's existing timber, masonry, plaster and glass finishes. Original vertex-painted piers, tiled porches, flowering trellises and pennants join the rooms to the old walls. Each roof gets a spire or twin chimney pots.

Each `<style>_studies` node has a uniform scale of 0.459 and an offset of (0, 0, 0.99) in game coordinates. Mount the file’s live signs and workbenches with this same transform. Keep the filename plaque at (0, 1.88, 1.85) relative to the building. The generator reimports the finished kit and checks the open frontage, study placement, shared geometry and digests of all four embedded street textures.

## Town gate

`gate.py` authors the project gate from original geometry, so it needs no downloaded library. Each named root is one part: two tower bodies, three crowns, the arch, the gallery and the fittings. Paint holds only light and wear, except on the gallery. `townGate.ts` tints the parts and picks a tower, crown, tree and banner from the project's identifier. Keep |x| < 1 clear below 1.7, because the walker passes under the arch. The export fails if a part that spans the passage hangs lower.

```sh
"${BLENDER_BIN:-blender}" --background --factory-startup --disable-autoexec --python-exit-code 1 \
  --python scripts/bramblewick-blender/gate.py -- "$BUILD/gate"
python3 scripts/bramblewick-blender/pack.py "$BUILD/gate/gate.glb"
node_modules/.bin/vitest run townGate.test.ts coastalStreets.test.ts
```

## Rebuild

Run from the dashboard directory with Blender 5.2.3 for the source scenes, Blender 4.3.2 for the final street pass and Python 3.13 for packaging. Set MODELS to the downloaded source directory and BUILD to an empty directory outside the checkout. Set BLENDER_BIN and PORCH_BLENDER_BIN to the respective Blender executables. The source generators save packed editable scenes, game GLBs and inspection renders.

```sh
set -eu
export BLENDER_BIN="${BLENDER_BIN:-blender}"
author_bramblewick_model() {
  script="$1"
  shift
  "$BLENDER_BIN" --background --threads 2 --factory-startup --disable-autoexec --python-exit-code 1 \
    --python "scripts/bramblewick-blender/$script.py" -- "$@"
}
author_bramblewick_model streets "$MODELS" "$BUILD/streets"
author_bramblewick_model house "$MODELS" "$BUILD/house"
author_bramblewick_model workshop "$MODELS" "$BUILD/workshop"
BLENDER_BIN="${PORCH_BLENDER_BIN:-/usr/bin/blender}" author_bramblewick_model porches \
  "$BUILD/streets/streets.glb" "$BUILD/house/house.glb" "$BUILD/porches"
python3 scripts/bramblewick-blender/pack.py "$BUILD/porches/streets.glb" "$BUILD/workshop/workshop.glb"
node_modules/.bin/vitest run coastalStreets.test.ts parcelClearance.test.ts coastalOverlook.test.ts \
  world.dom.test.ts fileHouse.test.ts \
  functionRoom.test.ts CoastalDistrict.dom.test.tsx
```

Commit the compressed runtime assets under `src/workspaces/agents/squad/village/interiors` with any generator changes. Preserve the named roots, embedded textures, vertex colors and ground plane. The street faces positive Z. The first stone step reaches Z 1.5516, about 0.488 units from the player's stopping point. Inspect both orientations, sight lines across the alley, and the clearance around each workbench.

## Verify in the game

Install the built release in T3 Code and record the manifest and inventory digests. Start a real thread on an authorized checkout. Verify the initial square, switch to the overview and back, then hold the movement control through the approach and gate. Check each of the six styles against the file or directory visible on disk. Open a file, click its actual 3D declaration sign, compare the workshop and source lines with the current file, return to the gate and cross to another project. Repeat after changing thread or worktree. Capture the resulting game screen and any failed or unavailable reads.

Leave the panel open and change threads in T3’s sidebar. Include another project and a linked checkout. Verify the panel follows without a second click. Choose an open working file in the destination and check that the operator walks to its actual gate without opening the editor. Check the name and branch at arrival. Interrupt a trip, resume it and redirect another one midway. Type in the composer during travel. Return to a previously visited function and verify its location and content against the current checkout. Record whether a running agent supplied any observations. A thread with no observed work can establish the route to a home or a selected file only.

A rendered model proves the export. A replay proves a specific input. Only the installed application can prove the connection from a T3 thread to its working files.
