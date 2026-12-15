# Unloaded instruments

Five centered 800 × 520 RGBA stills for the dashboard. The bobbins have no
outgoing threads, the reels have no tape, both pans are bare, the turnout is
closed and the violet glass specimen drawers are empty. The application owns
the actual state and explanation. The images contain no text or project data.

## Source and rebuild

Original procedural geometry, materials, camera and lighting under the repository
MIT license. The studio finishes and WebP workflow adapt the dashboard optics.
The Loom and Code macro studies informed the lighting and detailing. The sole
input is [render.py](render.py). No downloaded assets or linked scenes are used.

From the repository root with Blender 5.2.3 LTS (e13b728c6880) and cwebp 1.6.0
on PATH, save the editable scenes, Cycles PNGs and encoded WebPs outside the
source tree.

```sh
out=$(mktemp -d)
for scene in loom sessions costs delivery knowledge
do
  blender --background --factory-startup --disable-autoexec -t 6 --python-exit-code 1 \
    -P dashboard/scripts/optics/idle/render.py -- "$out" "$scene" || exit 1
done
```

The generator uses 40 samples, AgX, quality 94 and lossless alpha. It decodes
each WebP, compares the entire alpha channel with the PNG, checks for 20 pixels
of clearance and rejects files at or above 170,000 bytes. Inspect the WebPs
at 320 × 208 and 160 × 104 on light and dark backgrounds before copying only
the WebPs into `dashboard/src/viz/scene/idle/`. Denoising can vary by CPU.

## Original bake

TraceDecay source revision `d8698fb0518b391d78b7f10d473d5996b8235f87` with
the generator added. SHA-256 digests follow.

```
45c27ecd1f8437277cc4f546f303863a4e07859adf8fbbd2fe58549e93512cdf  dashboard/scripts/optics/idle/render.py
c40adfa9489a51790119ccfdc2797b618a0f8a75c81db40da5d73a6a68f693a7  dashboard/src/viz/scene/idle/costs.webp
749c7f07f523f0fbed921f5920d41797e7f7befbb7722ed637a13f55aad3d270  dashboard/src/viz/scene/idle/delivery.webp
28c575ca27ec6a1406a7f8c9f2bab4c2454163ef34f14308156e25c65541fb34  dashboard/src/viz/scene/idle/knowledge.webp
b84b269f747cbd0c3d9aaba39527dafcdff3d3f57882d111b8e51dd50f3f6357  dashboard/src/viz/scene/idle/loom.webp
41aa73b41b17b41ba77b6c71835b54de274441130a798aea0b90cc20ce1aa1cc  dashboard/src/viz/scene/idle/sessions.webp
```
