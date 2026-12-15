# Blender assets for the playable town

Bramblewick uses four self-contained GLBs. The street kit supplies six entrances, shared by the file and folder streets and the nearby resident homes. The open-front house and garden frame the current source file. A workshop holds the selected declaration. Source labels, doors, operation benches and controls are mounted by the game using the current checkout and file digest. Keep repository data out of the asset files.

## Editable inputs

The original Blender files are [CC0](https://creativecommons.org/publicdomain/zero/1.0/). Download and extract the listed files into one directory. The generators verify their SHA-256 digests before loading anything from a library. Use Blender with automatic script execution disabled.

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

The garden is original Blender geometry. Its game export culls hidden faces for the cutaway camera. Use the editable volumes when changing the viewpoint. The street generators adapt the buildings to the two alley orientations and rebuild trim, materials and doors in the shared footprint.

The final street pass in `porches.py` fits original vertex-painted meshes to the six exported shells. They share a tiled porch and a flowering trellis with a blue pennant. The roof gets either a spire or twin chimney pots. The game still supplies the nameplate at (0, 1.88, 1.85), change markers and link lamps. Keep the lower left bay clear for the waterwheel and anvil. The generator reimports the finished kit, compares each shell's triangle count and embedded texture digests with the input, then checks that the new geometry is shared.

## Rebuild

Run from the dashboard directory with Blender 5.2.3 for the source scenes, Blender 4.3.2 for the final street pass and Python 3.13 for packaging. Set MODELS to the downloaded source directory and BUILD to an empty directory outside the checkout. Set BLENDER_BIN and PORCH_BLENDER_BIN to the respective Blender executables. The source generators save packed editable scenes, game GLBs and inspection renders.

```sh
set -eu
export BLENDER_BIN="${BLENDER_BIN:-blender}"
author_bramblewick_model() {
  "$BLENDER_BIN" --background --factory-startup --disable-autoexec --python-exit-code 1 \
    --python "scripts/bramblewick-blender/$1.py" -- "$2" "$3"
}
author_bramblewick_model streets "$MODELS" "$BUILD/streets"
BLENDER_BIN="${PORCH_BLENDER_BIN:-/usr/bin/blender}" author_bramblewick_model porches \
  "$BUILD/streets/streets.glb" "$BUILD/porches"
author_bramblewick_model house "$MODELS" "$BUILD/house"
author_bramblewick_model workshop "$MODELS" "$BUILD/workshop"
author_bramblewick_model garden "$BUILD/garden" "$BUILD/house/house.glb"
python3 scripts/bramblewick-blender/pack.py "$BUILD/porches/streets.glb" \
  "$BUILD/house/house.glb" "$BUILD/workshop/workshop.glb" "$BUILD/garden/garden.glb"
node_modules/.bin/vitest run coastalStreets.test.ts streetClearance.test.ts coastalOverlook.test.ts \
  world.dom.test.ts fileHouse.test.ts \
  functionRoom.test.ts CoastalDistrict.dom.test.tsx
```

Commit the four compressed assets under `src/workspaces/agents/squad/village/interiors` with any generator changes. Preserve the named roots, embedded textures, vertex colors and ground plane. The street door faces positive Z in the game, with the planks at 1.34. The player's stopping point is 0.70 units from that plane. Reimport the GLB to inspect both orientations, the framing of the cutaway and clearances at the benches.

## Verify in the game

Install the built release in T3 Code and record the manifest and inventory digests. Start a real thread on an authorized checkout. Verify the initial square, switch to the overview and back, then hold the movement control through the approach and gate. Check each of the six styles against the file or directory visible on disk. Open a file, click its actual 3D declaration sign, compare the workshop and source lines with the current file, return to the gate and cross to another project. Repeat after changing thread or worktree. Capture the resulting game screen and any failed or unavailable reads.

Leave the panel open and change threads in T3’s sidebar. Include another project and a linked checkout. Verify the panel follows without a second click. Choose an open working file in the destination and check that the operator walks to its actual gate without opening the editor. Check the name and branch at arrival. Interrupt a trip, resume it and redirect another one midway. Type in the composer during travel. Return to a previously visited function and verify its location and content against the current checkout. Record whether a running agent supplied any observations. A thread with no observed work can establish the route to a home or a selected file only.

A rendered model proves the export. A replay proves a specific input. Only the installed application can prove the connection from a T3 thread to its working files.
