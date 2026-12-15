# Dashboard optics

The dashboard draws one 512 × 512 cell from the 1536 × 1536 RGBA sheet at a time.
The cells run left to right from the top.

| Left | Center | Right |
| --- | --- | --- |
| Lens | Stud | Reel |
| Prism | Gear | Disc |
| Socket | Knob | Crystal |

Each silhouette has at least 21 pixels of transparent clearance on every side.
The dial index points up at zero rotation. The renderer supplies contact shadows,
labels, state and selection separately. The artwork contains no project data.

## Source

Original procedural models, shaders and studio lighting for TraceDecay, under the
repository's MIT license. The Code and Loom macro studies informed the finishes.
All input geometry and materials are defined in [render.py](render.py). There
are no external assets. Each part has its own collection in the editable scene.

## Rebuild from the repository root

Use Blender 5.2.3 LTS (e13b728c6880) and cwebp 1.6.0 on PATH. The generator
saves the Blender scene and Cycles PNG, encodes the WebP at quality 94, compares
decoded alpha values and checks all nine margins. Inspect the render at source
and display sizes before copying the WebP into the dashboard.

```sh
out=$(mktemp -d)
blender --background --factory-startup --disable-autoexec -t 6 --python-exit-code 1 \
  -P dashboard/scripts/optics/render.py -- "$out"
cp "$out/optics.webp" dashboard/src/viz/scene/optics.webp
```

The original render used 48 samples with CPU denoising and AgX on macOS.
Different processors and denoisers can produce slightly different pixels.

- `render.py` SHA-256 `691db81814ee1800225a22d169247ed5afd5bc9a27486e1c1a3eb14d875cbe25`
- `optics.webp` SHA-256 `941357250e3eb1985a4f580f03005f1de8b64a939177c4753d355bc35467b090`

## Workbench and finishes

The compass sits on a bench lit and rendered in Cycles. It uses two
[CC0 Poly Haven models](https://polyhaven.com/license),
[Vintage Microscope](https://polyhaven.com/a/vintage_microscope) by Luis José
Fernández Rodríguez and [Filmstrip Projector 8mm](https://polyhaven.com/a/filmstrip_projector_8mm)
by PeterM. The generator sets their poses and adds custom hardware.

The dark finish comes from [ambientCG Metal063](https://ambientcg.com/a/Metal063)
under [CC0](https://docs.ambientcg.com/license/). The glass uses surface marks from
[Blue Metal Plate](https://polyhaven.com/a/blue_metal_plate), also CC0. The input
manifests pin download addresses and SHA-256 values. Only baked images ship.
Run from the repository root with Blender, cwebp and uv installed.

```sh
work=$(mktemp -d)
cp -R dashboard/scripts/optics/{bench,surfaces} "$work"
python3 "$work/bench/fetch.py"
blender -b --factory-startup --disable-autoexec -t 3 --python-exit-code 1 -P "$work/bench/bench.py"
cwebp -q 94 -m 6 -sharp_yuv "$work/bench/bench.png" -o dashboard/src/theme/bench.webp
uv run --with numpy --with scipy --with pillow python "$work/surfaces/build.py"
cp "$work"/surfaces/tiles/{gunmetal,glass-wear}.webp dashboard/src/theme/
```
