"""Rebuild the street kit from Daniel Andersson's CC0 OpenGameArt downloads.

blender -b --factory-startup --disable-autoexec --python-exit-code 1 -P streets.py -- SOURCES OUTPUT

Extract the six .blend files as their numeric download IDs. The medieval-house-pack
supplies houses 1–4, medieval-blacksmith and medieval-waterpowered-sawmill the trades.
All new construction uses game coordinates (x, height, forward). Blender's -Y is forward.
"""
from collections import defaultdict
from hashlib import sha256
from math import cos, pi, sin, tau
from pathlib import Path
from random import Random
import json
import struct
import sys

import bpy
import numpy as np
from mathutils import Vector

sources, out = (Path(s).resolve() for s in sys.argv[sys.argv.index("--") + 1 :])
out.mkdir(parents=True, exist_ok=True)
# ID, input SHA256, roof glaze, joinery, limewash
plans = {
    "mill": (
        75340,
        "230f8260d35254551f0ca07b4a37e022816823e307becb66badda65d8f47b532",
        "ec7045",
        "13646a",
        "ffe4ac",
    ),
    "forge": (
        75729,
        "80cb599443e582b1e5238fb44af31dd6e128925a773899f27cec28d1089ec2fd",
        "a6504d",
        "8e3430",
        "ffc58d",
    ),
    "library": (
        75519,
        "3ee3158d231060500fc15b175592759c12a0a0dc12656e49f36bd39f807682d6",
        "d45c37",
        "326272",
        "ffe5ae",
    ),
    "cottage": (
        75861,
        "e41e1bacb9d3e08bd9162257c0cc6b87cd39415dfe5c53e6d67f0391109018bb",
        "f5804e",
        "2a8b85",
        "fff0ba",
    ),
    "observatory": (
        75862,
        "747538d2939a5b249756816976a19aff487fed68c0254150683a9c202aa010d6",
        "566492",
        "344577",
        "ffddba",
    ),
    "glasshouse": (
        75864,
        "d27094601a0aa51a9a7a93cbec381362d989064c54671eca00aee707160d97dd",
        "2f9894",
        "136252",
        "ffeca1",
    ),
}
rng = Random(68491)
pick = rng.choice
u = rng.uniform
oak = "97512e"
nut = "663320"
dark = "421f22"
brass = "cf792c"
gold = "ffcf68"
honey = "ffae30"
stone = "cea381"
silk = "ffebba"
both = (-1, 1)
textured = {"Beam", "Brick", "Tile", "Wall"}
images = {}
materials = {}
batches = defaultdict(list)
provenance = {}


def grain(label, source, contrast):
    image = bpy.data.images[source]
    image.scale(512, 256 if label == "Tile" else 512)
    pixels = np.empty((image.size[1] * 512, 4), dtype=np.float32)
    image.pixels.foreach_get(pixels.ravel())
    tone = np.sqrt(np.maximum(pixels[:, :3].mean(axis=1), 0))
    tone = (tone - tone.mean()) / max(0.001, tone.std())
    pixels[:, :3] = np.clip(0.79 + contrast * tone[:, None], 0.15, 1)
    images[label] = pixels


def surface(label):
    if label in materials:
        return materials[label]
    mat = bpy.data.materials.new(label)
    mat.use_nodes = True
    tree = mat.node_tree
    shader = tree.nodes.get("Principled BSDF")
    tint = tree.nodes.new("ShaderNodeVertexColor")
    tint.layer_name = "Paint"
    tint.location = (-820, 100)
    color = tint.outputs[0]
    if label in images:
        px = images[label]
        img = bpy.data.images.new(label, width=512, height=len(px) // 512, alpha=False)
        img.pixels.foreach_set(px.ravel())
        img.pack()
        tex = tree.nodes.new("ShaderNodeTexImage")
        tex.image = img
        tex.location = (-820, 500)
        mix = tree.nodes.new("ShaderNodeMixRGB")
        mix.blend_type = "MULTIPLY"
        mix.inputs[0].default_value = 1
        mix.location = (-445, 370)
        tree.links.new(tex.outputs[0], mix.inputs[1])
        tree.links.new(color, mix.inputs[2])
        color = mix.outputs[0]
    tree.links.new(color, shader.inputs["Base Color"])
    shader.inputs["Roughness"].default_value = 0.81
    if label == "Gilt":
        shader.inputs["Metallic"].default_value = 0.35
        shader.inputs["Roughness"].default_value = 0.39
    if label in ("Lamp", "Crystal"):
        shader.inputs["Emission Color"].default_value = (
            (1, 0.363, 0.041, 1) if label == "Lamp" else (0.021, 0.37, 0.418, 1)
        )
        shader.inputs["Emission Strength"].default_value = 1.18 if label == "Lamp" else 0.73
    materials[label] = mat
    return mat


def face(points, c, m="Enamel", uv=None):
    if uv is None and m in textured:
        a, b, d = map(Vector, points[:3])
        e = (b - a).normalized()
        f = e.cross(d - a).normalized().cross(e)
        uv = [(e.dot(Vector(p)), f.dot(Vector(p))) for p in points]
    batches[m].append((points, c, uv))


def locate(part, x, y, z):
    # Recut the lower storeys at pedestrian scale without stretching the roof pitches.
    if name == "mill":
        if part == "Wheel":
            return (-1.345 + (x - 0.675) * 0.381, 0.84 + z * 0.381, 1.48 - y * 0.213)
        return (
            (x - 1.49) * 0.387,
            0.54 + (z - 0.67) * 0.565 if z > 0.67 else (z + 2.37) * 0.1776,
            (1.307 if part in ("Foundation", "Floor") else 1.49) - (y - 1.38) * 0.398,
        )
    if name == "library":
        if part.startswith("Chimney"):
            z = min(z, 9) + max(0, z - 9) * 0.5
        return (
            (x + 8.28) * 0.586,
            min(z + 1.14, 2.59) * 0.764 + max(0, z - 1.45) * 0.403,
            1.55 - (y + 4.47) * 0.414,
        )
    if name == "cottage":
        return ((x + 2.26) * 0.31, max(z, 0) * 0.59, 1.31 - (y + 1.23) * 0.306)
    if name == "observatory":
        return (
            (x - 2.66) * 0.319,
            min(z + 1.14, 2.54) * 0.64 + max(0, z - 1.4) * 0.273,
            1.32 - (y + 3.27) * 0.35,
        )
    if name == "forge":
        if part.startswith("Anvil"):
            return (-1.54 + (y + 0.04) * 0.96, 0.05 + (z + 1.07) * 1.01, 1.24 + (x + 2.75) * 0.85)
        if part == "Forge":
            return (-1.56 + (x + 3.51) * 0.55, 0.03 + (z + 1.09) * 0.68, 0.52 - (y + 1.3) * 0.6)
        return (
            -0.89 + (x + 2.33) * (0.226 if x < -2.33 else 0.591),
            (z + 1.14) * 0.527,
            1.42 - (y + 3.4) * 0.274,
        )
    return ((x + 0.21) * 0.279, (z + 1.09) * 0.491, 1.46 - (y + 3.1) * 0.349)


def retain(part, ps):
    if "Handle" in part or "Step" in part or part.startswith("Door"):
        return False
    if name == "mill":
        return part in ("Foundation", "Roof", "RoofFrame", "WoodenFrame", "Floor", "Wheel")
    if name == "forge":
        return part in (
            "Roof",
            "RoofFrame",
            "WoodenBeams",
            "WoodenBeamsExtraFront",
            "WoodenBeamsExtraBack",
            "Chimney",
            "ChimneyPipes",
            "Anvil",
            "AnvilStand",
            "AnvilBolts",
            "Forge",
            "WindowFrames",
        ) or part.startswith(("Level", "Window"))
    if name == "library":
        return ("Left" in part or part in ("Roof", "BalconyWood", "RoofBalcony")) and max(
            p.x for p in ps
        ) < -4.58
    if name == "observatory":
        return (
            part != "WoodenStair"
            and max(p.z for p in ps) < 10.8
            and not (part == "WindowFrames" and min(p.y for p in ps) < 0.25 and max(p.z for p in ps) < 4)
        )
    return True


def repurpose():
    number, digest, _, _, _ = plans[name]
    path = sources / f"{number}.blend"
    if sha256(path.read_bytes()).hexdigest() != digest:
        raise ValueError(f"Unexpected source for {name}: {path}")
    bpy.ops.wm.open_mainfile(filepath=str(path), load_ui=False, use_scripts=False)
    if name == "library":
        for args in (
            ("Tile", "RoofTiles.jpg", 0.185),
            ("Beam", "Wood.jpg", 0.115),
            ("Wall", "PlasterLarge.jpg", 0.086),
            ("Brick", "GreyBricks2.jpg", 0.16),
        ):
            grain(*args)
    count = defaultdict(int)
    for obj in sorted(bpy.context.scene.objects, key=lambda o: o.name):
        if obj.type != "MESH":
            continue
        part = obj.name
        mesh = obj.data
        verts = [obj.matrix_world @ v.co for v in mesh.vertices]
        for poly in mesh.polygons:
            ps = [verts[i] for i in poly.vertices]
            if not retain(part, ps):
                continue
            coords = [(x, max(0, h), z) for x, h, z in (locate(part, *p) for p in ps)]
            mat = mesh.materials[poly.material_index]
            kind = mat.name if mat else "Wood"
            if kind == "RoofTiles":
                m, c = "Tile", roof
            elif "Window" in kind:
                m, c = "Lamp", honey
            elif kind == "Plaster":
                m, c = "Wall", plaster
            elif "Stone" in kind or "Brick" in kind:
                m, c = "Brick", pick(("edc9a0", "d9bca4", "e6bd93"))
            elif "Iron" in kind or "Metal" in kind or kind == "Coal":
                m, c = "Gilt", brass if name == "mill" else "493c4a"
            else:
                m, c = "Beam", pick(("a25a32", "904524", "874028", "ab6136"))
            uv = (
                [tuple(mesh.uv_layers.active.data[i].uv) for i in poly.loop_indices]
                if m in textured
                else None
            )
            face(coords, c, m, uv)
            count[part] += 1
    provenance[name] = dict(source=path.name, sha256=digest, faces=dict(count))


def panel(x, y, z, w, h, c, m="Enamel"):
    face([(x + i * w / 2, y + j * h / 2, z) for i, j in ((-1, -1), (1, -1), (1, 1), (-1, 1))], c, m)


def box(x, y, z, w, h, d, c=oak, m="Beam"):
    a = [
        (x + i * w / 2, y + j * h / 2, z + k * d / 2)
        for k in both
        for i, j in ((-1, -1), (1, -1), (1, 1), (-1, 1))
    ]
    for indices in ((3, 2, 1, 0), (4, 5, 6, 7), (0, 1, 5, 4), (1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7)):
        face([a[i] for i in indices], c, m)


def stroke(x, y, X, Y, z, w, c, m="Enamel"):
    scale = w / (2 * max(0.0001, ((x - X) ** 2 + (y - Y) ** 2) ** 0.5))
    a, b = (Y - y) * scale, (x - X) * scale
    face([(x + a, y + b, z), (X + a, Y + b, z), (X - a, Y - b, z), (x - a, y - b, z)], c, m)


def turn(x, y, z, profile, c, m="Gilt", n=10):
    last = None
    for dh, r in profile:
        row = [(x + r * cos(i * tau / n), y + dh, z + r * sin(i * tau / n)) for i in range(n)]
        if last:
            for i in range(n):
                face([last[i - 1], row[i - 1], row[i], last[i]], c, m)
        else:
            face(row, c, m)
        last = row
    face(last[::-1], c, m)


def disc(x, y, z, r, c, m="Enamel", n=16):
    face([(x + r * cos(i * tau / n), y + r * sin(i * tau / n), z) for i in range(n)], c, m)


def band(x, y, z, r, w, c, m="Gilt", end=tau, n=18):
    for i in range(n):
        face(
            [
                (x + radius * cos(a), y + radius * sin(a), z)
                for a, radius in (
                    (end * i / n, r),
                    (end * (i + 1) / n, r),
                    (end * (i + 1) / n, r - w),
                    (end * i / n, r - w),
                )
            ],
            c,
            m,
        )


def star(x, y, z, r, c=gold):
    face(
        [
            (x + r * k * cos(i * pi / 4), y + r * k * sin(i * pi / 4), z)
            for i in range(8)
            for k in [0.38 if i % 2 else 1]
        ],
        c,
        "Gilt",
    )


def lantern(x, y, z):
    box(x, y + 0.245, z - 0.12, 0.047, 0.053, 0.31, brass, "Gilt")
    turn(x, y, z, [(-0.128, 0.069), (0.071, 0.096)], honey, "Lamp", 6)
    turn(x, y, z, [(0.071, 0.12), (0.098, 0.114), (0.15, 0.04), (0.25, 0.013)], nut, "Gilt", 6)
    turn(x, y, z, [(-0.196, 0.018), (-0.131, 0.091), (-0.113, 0.09)], brass, "Gilt", 6)
    for i in both:
        stroke(x + i * 0.043, y - 0.12, x + i * 0.064, y + 0.08, z + 0.078, 0.013, brass)


def garden(x, y, z, w):
    z = min(1.45, z)
    box(x, y - 0.078, z - 0.048, w, 0.156, 0.19, nut)
    box(x, y - 0.017, z - 0.04, w + 0.042, 0.043, 0.226, brass, "Gilt")
    for j in range(round(w * 12) + 1):
        X = x - w * 0.47 + j * w * 0.94 / round(w * 12)
        Y = y + u(0.009, 0.102)
        for side in both:
            a = u(0.055, 0.138) * side
            b = u(-0.111, 0.127)
            col = pick(("41692b", "569337", "91ac45", "174938"))
            face(
                [
                    (X, Y - 0.057, z + 0.036),
                    (X + a * 0.46, Y + b * 0.52 - 0.052, z + 0.09),
                    (X + a, Y + b, z + 0.083),
                    (X + a * 0.28, Y + b * 0.41 + 0.043, z + 0.092),
                ],
                col,
            )
        for t in (0, 1):
            q = X + u(-0.035, 0.035)
            h = Y + t * 0.074 + u(-0.04, 0.021)
            r = u(0.037, 0.065)
            col = pick(("ff7891", "ee356a", "fff1ce", "ffacd1", "ec3987", "ff607b"))
            d = z + 0.108 + u(0, 0.019)
            face(
                [
                    (q + r * k * cos(i * pi / 5), h + r * k * sin(i * pi / 5), d + 0.016 * k)
                    for i in range(10)
                    for k in [0.51 if i % 2 else 1]
                ],
                col,
            )
            disc(q, h, d + 0.019, r * 0.34, "ffce50", "Enamel", 5)


def arch(x, y, z, w, h, c, m="Lamp", frame=nut):
    r = w / 2
    a = y + h - r
    outline = [(x - r, y, z), (x + r, y, z)] + [
        (x + r * cos(i * pi / 12), a + r * sin(i * pi / 12), z) for i in range(13)
    ]
    face(outline, c, m)
    band(x, a, z + 0.01, r + 0.06, 0.075, frame, "Beam", pi, 12)
    for s in both:
        box(x + s * (r + 0.018), (a + y) / 2, z + 0.01, 0.062, a - y, 0.067, frame)
    return a


def window(x, y, z, w, h, flowers=True, glass=False):
    m = "Crystal" if glass else "Lamp"
    a = arch(x, y, z, w, h, "85ead7" if glass else honey, m)
    band(x, a, z + 0.013, w / 2 + 0.015, 0.018, gold, "Gilt", pi, 10)
    for i in both:
        X = x + i * w * 0.163
        panel(X, y + h * 0.49, z + 0.027, 0.027, h * 0.98, dark)
    for j in (a, (y + a) / 2):
        panel(x, j, z + 0.03, w, 0.035, dark)
    box(x, y - 0.017, z, w + 0.16, 0.078, 0.155, nut)
    if flowers:
        garden(x, y - 0.014, z + 0.096, w + 0.125)


def wheel_window(x, y, z, r, glass=False):
    disc(x, y, z, r + 0.08, nut, "Beam", 24)
    disc(x, y, z + 0.007, r, "87e8f0" if glass else honey, "Crystal" if glass else "Lamp", 24)
    for i in range(8):
        a = i * pi / 4
        stroke(x, y, x + r * cos(a), y + r * sin(a), z + 0.012, 0.036, dark)
    band(x, y, z + 0.015, r + 0.028, 0.025, gold)
    disc(x, y, z + 0.02, r * 0.29, accent)
    star(x, y, z + 0.024, r * 0.25)


def entry():
    # The threshold and plank fronts stay at exactly (0,0,1.34) for every runtime sign.
    box(0, 0.842, 0.97, 1.235, 1.684, 0.686, plaster, "Wall")
    a = arch(0, 0, 1.328, 0.846, 1.505, dark, "Beam")
    for i in range(9):
        x = (i - 4) * 0.093
        panel(
            x,
            0.526,
            1.34,
            0.088,
            1.052,
            accent if name in ("forge", "cottage", "observatory") else ("b25e31" if i % 2 else oak),
            "Beam",
        )
    face([(0.413 * cos(i * pi / 14), a + 0.413 * sin(i * pi / 14), 1.341) for i in range(15)], honey, "Lamp")
    for i in range(1, 6):
        stroke(0, a, 0.414 * cos(i * pi / 6), a + 0.414 * sin(i * pi / 6), 1.355, 0.026, nut)
    box(0, a - 0.013, 1.352, 0.89, 0.071, 0.058, nut)
    for y in (0.16, 0.881):
        panel(0, y, 1.353, 0.84, 0.049, dark)
        for s in both:
            star(0.313 * s, y, 1.359, 0.054)
    for r, w, c in ((0.58, 0.103, nut), (0.521, 0.026, gold), (0.448, 0.038, brass)):
        band(0, a, 1.386 + r * 0.01, r, w, c, "Gilt" if c != nut else "Beam", pi, 16)
    for s in both:
        x = s * 0.519
        box(x, a / 2, 1.356, 0.13, a, 0.104, nut)
        box(x, 0.125, 1.353, 0.185, 0.25, 0.165, stone, "Brick")
        for Y in (0.276, 1.06):
            box(x, Y, 1.376, 0.187, 0.067, 0.148, brass, "Gilt")
        lantern(s * 0.647, 1.271, 1.466)
    disc(0.257, 0.578, 1.369, 0.075, dark)
    band(0.257, 0.559, 1.39, 0.059, 0.02, gold, "Gilt", tau, 10)
    star(0.257, 0.626, 1.397, 0.043)
    star(0, 1.59, 1.414, 0.087)


def gable(x, y, z, w, h):
    # Recessed dormer cheek, twin verge boards and a gilded ridge.
    a, b = x - w / 2, x + w / 2
    face([(a, y, z), (b, y, z), (x, y + h, z)], plaster, "Wall")
    for s in both:
        X = x + s * w / 2
        face([(X, y, z), (x, y + h, z), (x, y + h, z - 1.48), (X, y, z - 1.48)], roof, "Tile")
        stroke(X, y, x, y + h, z + 0.018, 0.146, nut, "Beam")
        stroke(X, y + 0.019, x, y + h + 0.019, z + 0.026, 0.027, gold, "Gilt")
        stroke(X, y + 0.081, x, y + h + 0.081, z + 0.022, 0.09, roof, "Tile")
    turn(x, y + h, z, [(-0.07, 0.084), (0.112, 0.061), (0.237, 0.008)], brass, "Gilt", 6)


def vine(x, y, z, length):
    """Train a spray of climbing roses up a timber."""
    for i in range(round(length / 0.076)):
        X = x + 0.038 * cos(i * 0.6)
        Y = y + 0.076 * i
        stroke(X, Y, X + 0.038 * sin(i * 0.6 + 0.1), Y + 0.085, z, 0.027, "4d6c21")
        for k in both:
            a = k * u(0.069, 0.147)
            b = u(-0.081, 0.109)
            face(
                [
                    (X, Y, z),
                    (X + a * 0.5, Y + b * 0.35 - 0.044, z + 0.048),
                    (X + a, Y + b, z + 0.046),
                    (X + a * 0.5, Y + b * 0.35 + 0.047, z + 0.042),
                ],
                pick(("287032", "678e27", "9abb4a", "496815")),
            )
        if i % 3 != 1:
            X += u(-0.077, 0.077)
            d = z + u(0.06, 0.088)
            face(
                [
                    (X + 0.072 * r * cos(j * pi / 5), Y + 0.072 * r * sin(j * pi / 5), d + 0.02 * r)
                    for j in range(10)
                    for r in [0.46 if j % 2 else 1]
                ],
                pick(("af2340", "f66a6e", "ff9385", "fee491", "f1548f")),
            )
            disc(X, Y, d + 0.019, 0.019, gold, "Enamel", 5)


def mill():
    # Close the open saw shed and glaze the gable ends.
    for side in both:
        X = side * 1.971
        face([(X, 2.35, -1.356), (X, 2.35, 1.229), (X, 3.91, 0.02)], plaster, "Wall")
        for i in (-1, 0, 1):
            box(side * 1.994, 1.372, 0.721 * i, 0.073, 1.79, 0.073, nut)
        for k in both:
            box(side * 1.994, 1.355, 0.398 * k, 0.081, 0.75, 0.49, honey, "Lamp")
            box(side * 2.042, 1.355, 0.398 * k, 0.035, 0.811, 0.039, nut)
        for Y in (0.903, 1.381, 1.831):
            box(side * 2.04, Y, 0, 0.055, 0.059, 2.203, nut)
    vine(1.918, 0.164, 1.377, 1.937)
    for i in range(16):
        a = i * pi / 8
        disc(-1.345 + 0.717 * cos(a), 0.84 + 0.717 * sin(a), 1.526, 0.024, gold, "Gilt", 6)
    for side in both:
        lantern(side * 1.764, 1.815, 1.447)

    box(0, 1.429, -0.062, 3.96, 1.89, 2.566, plaster, "Wall")
    box(0, 2.148, 1.266, 4.017, 0.171, 0.181, nut)
    box(0, 2.25, 1.38, 4.018, 0.04, 0.042, brass, "Gilt")
    # Waterwheel, salvaged as one assembly, resited beside the entrance.
    band(-1.345, 0.84, 1.516, 0.736, 0.043, brass, "Gilt", tau, 28)
    disc(-1.345, 0.84, 1.526, 0.157, nut, "Beam")
    band(-1.345, 0.84, 1.534, 0.144, 0.033, gold)
    star(-1.345, 0.84, 1.547, 0.11)
    window(1.307, 0.541, 1.354, 0.785, 1.301)
    gable(0, 2.262, 1.45, 2.29, 1.275)
    disc(0, 2.722, 1.463, 0.421, nut, "Beam", 24)
    disc(0, 2.722, 1.47, 0.355, silk, "Lamp", 24)
    band(0, 2.722, 1.48, 0.381, 0.044, brass)
    for i in range(12):
        a = i * pi / 6
        stroke(0.266 * cos(a), 2.722 + 0.266 * sin(a), 0.32 * cos(a), 2.722 + 0.32 * sin(a), 1.49, 0.037, nut)
    for X, Y in ((-0.17, 2.864), (0.223, 2.9)):
        stroke(0, 2.722, X, Y, 1.499, 0.038, dark)
    disc(0, 2.722, 1.514, 0.046, brass)
    garden(1.514, 2.203, 1.388, 0.922)
    garden(-1.514, 2.203, 1.388, 0.922)


def forge():
    # Smoked iron straps and chased copper rivets.
    for y in (0.137, 0.417):
        turn(-1.54, y, 1.239, [(0, 0.237), (0.043, 0.237)], "49343b", "Gilt", 10)
        for j in range(3):
            disc(-1.54 + (j - 1) * 0.128, y + 0.021, 1.482, 0.021, gold, "Gilt", 6)
    for side in both:
        panel(0.349 + side * 0.874, 2.755, 1.272, 0.257, 0.902, accent)
        panel(0.349 + side * 0.874, 2.355, 1.279, 0.259, 0.054, brass)
        star(0.349 + side * 0.874, 2.793, 1.286, 0.116)
    garden(-1.545, 1.311, 1.277, 0.934)
    box(-1.523, 1.204, 0.968, 1.025, 0.123, 0.643, nut)

    # Faceted oriel retained above the smithy. Banked furnace behind the imported anvil.
    box(-1.517, 0.629, 0.354, 1.129, 1.258, 0.622, "bf846b", "Brick")
    arch(-1.52, 0.217, 0.688, 0.81, 0.889, "3f2832", "Enamel")
    for i in range(13):
        x = -1.864 + i * 0.057
        y = u(0.46, 0.76)
        face(
            [(x - 0.077, 0.32, 0.849), (x + 0.069, 0.33, 0.849), (x + u(-0.062, 0.071), y, 0.85)],
            honey,
            "Lamp",
        )
    box(1.229, 0.964, 1.176, 0.8, 1.843, 0.178, "e5ac81", "Brick")
    window(1.209, 0.444, 1.278, 0.571, 1.111)
    for x in (-1.701, 1.514):
        y = 1.872 if x < 0 else 4.392
        box(x, y * 0.5, -0.35, 0.354, y, 0.424, "d68e71", "Brick")
        for h, w in [(0, 0.442), (0.113, 0.38), (0.246, 0.473)]:
            box(x, y + h, -0.35, w, 0.098, w, "d99a6c", "Brick")
        turn(x, y + 0.294, -0.35, [(0, 0.131), (0.311, 0.147), (0.358, 0.174)], nut, "Beam", 8)
    for i in (-1, 0, 1):
        panel(0.347 + i * 0.315, 2.83, 1.419, 0.188, 0.377, honey, "Lamp")
        panel(0.347 + i * 0.315, 2.83, 1.424, 0.021, 0.377, nut)
    garden(0.347, 2.546, 1.42, 1.048)
    star(0.349, 3.75, 1.345, 0.197)


def library():
    for side in both:
        vine(side * 1.783, 0.148, 1.328, 1.707)
        lantern(side * 0.86, 2.676, 1.442)
        # Two hanging pennants below the reading loft.
        X = side * 1.333
        face(
            [
                (X - 0.135, 4.254, 0.777),
                (X + 0.135, 4.254, 0.777),
                (X + 0.135, 3.736, 0.992),
                (X, 3.618, 1.045),
                (X - 0.135, 3.736, 0.992),
            ],
            accent,
        )
        star(X, 3.892, 0.95, 0.111)

    # Close the connector cut and replace the old stair landing with bookshop glazing.
    box(0, 0.955, 0.841, 3.813, 1.91, 0.244, plaster, "Wall")
    box(0, 2.439, 0.652, 3.708, 0.99, 0.341, nut)
    for s in both:
        x = s * 1.275
        window(x, 0.459, 1.092, 0.808, 1.291)
        window(x, 2.143, 0.85, 0.532, 0.722, False)
        for X in (s * 0.677, s * 1.716):
            for j in range(3):
                yy = 2.058 + j * 0.28
                box(X, yy, 0.94, 0.46, 0.052, 0.183, oak)
                for k in range(5):
                    col = pick(("803132", "166071", "875c2b", "af4726", "457051"))
                    h = u(0.171, 0.253)
                    xx = X + (k - 2) * 0.081
                    box(xx, yy + 0.026 + h / 2, 0.944, 0.073, h, 0.116, col, "Enamel")
                    panel(xx, yy + 0.062, 1.005, 0.07, 0.017, gold)
        garden(x, 2.355, 1.446, 0.847)
    window(0, 2.177, 0.878, 0.57, 0.68, False)
    wheel_window(0, 4.367, 0.767, 0.249)


def cottage():
    for s in both:
        x = 1.237 * s
        window(x, 0.416, 1.211, 0.853, 1.003)
        window(x, 2.143, 1.308, 0.577, 0.811)
        for j in range(9):
            X = x + (j - 4) * 0.136
            col = silk if j % 2 else accent
            face(
                [
                    (X - 0.068, 1.517, 1.485),
                    (X + 0.068, 1.517, 1.485),
                    (X + 0.068, 1.788, 1.122),
                    (X - 0.068, 1.788, 1.122),
                ],
                col,
            )
            disc(X, 1.509, 1.487, 0.068, col, "Enamel", 10)
            panel(X, 1.52, 1.486, 0.136, 0.057, col)
        for k in both:
            stroke(x + k * 0.565, 1.495, x + k * 0.565, 1.306, 1.304, 0.037, nut)
    gable(0, 2.998, 1.438, 1.997, 1.238)
    box(0, 2.541, 1.243, 1.209, 0.932, 0.357, plaster, "Wall")
    window(0, 2.446, 1.453, 0.692, 1.136)
    for s in both:
        panel(0.483 * s, 2.846, 1.462, 0.16, 0.681, accent)
        star(0.483 * s, 2.846, 1.473, 0.085)
    garden(0, 2.156, 1.387, 1.481)


def observatory():
    # Projecting bay below the east dormer. Copper flashing covers the new wing joint.
    box(0.89, 1.848, 0.654, 1.669, 0.117, 1.237, nut)
    box(0.89, 1.893, 0.654, 1.681, 0.043, 1.253, brass, "Gilt")
    box(0.99, 1.939, 0.687, 1.488, 0.059, 1.098, roof, "Tile")
    for side in both:
        box(side * 1.655, 0.842, 1.173, 0.119, 1.684, 0.079, nut)
        vine(side * 1.646, 0.137, 1.245, 1.586)
    box(-0.61, 3.698, 0.754, 0.652, 0.582, 0.885, accent)

    # Retain the stair tower up to its eaves, seat the meridian dome on the cut.
    x, z = -0.61, 0.734
    turn(x, 4.031, z, [(-0.26, 0.425), (-0.077, 0.557), (0.031, 0.557), (0.077, 0.613)], nut, "Beam", 16)
    turn(x, 4.097, z, [(0, 0.634), (0.086, 0.634), (0.131, 0.565)], brass, "Gilt", 16)
    dome = [(0.574 * cos(i * pi / 12), 0.583 * sin(i * pi / 12)) for i in range(6)] + [(0.027, 0.583)]
    for i in range(16):
        a = i * tau / 16
        for j in range(6):
            for offset, mat, c in (
                (tau / 16, "Enamel", "296375" if i % 2 else "348089"),
                (0.049, "Gilt", gold),
            ):
                lift = 0.009 if mat == "Gilt" else 0
                face(
                    [
                        (x + (r + lift) * cos(b), 4.203 + h + lift, z + (r + lift) * sin(b))
                        for k, b in ((j, a), (j + 1, a), (j + 1, a + offset), (j, a + offset))
                        for r, h in [dome[k]]
                    ],
                    c,
                    mat,
                )
    turn(x, 4.77, z, [(0, 0.106), (0.071, 0.103), (0.141, 0.026), (0.383, 0.017)], gold, "Gilt", 8)
    star(x, 5.101, z + 0.03, 0.201)
    wheel_window(x, 3.371, 1.269, 0.39, True)
    for s in both:
        star(x + s * 0.498, 3.46, 1.284, 0.091)
    box(0, 0.919, 0.711, 3.361, 1.838, 0.868, plaster, "Wall")
    for s in both:
        x = s * 1.155
        window(x, 0.443, 1.174, 0.621, 1.141)
    window(1.022, 2.139, 0.407, 0.53, 0.719)
    window(-1.065, 2.178, 1.225, 0.53, 0.648, False)
    garden(-1.092, 2.116, 1.223, 1.148)


def glasshouse():
    for side in both:
        vine(side * 1.959, 0.069, 1.277, 1.195)
        garden(side * 1.336, 1.223, 1.405, 1.237)
        # Leaded lozenges and jewel centers over the conservatory bays.
        for j in both:
            X = side * 1.314 + j * 0.364
            for a in both:
                for b in both:
                    face(
                        [
                            (X, 1.696, 1.019),
                            (X + a * 0.258, 1.696, 1.019),
                            (X, 1.696 + b * 0.299, 1.019 - b * 0.264),
                        ],
                        "359c98" if a == b else "61bcb1",
                        "Enamel",
                    )
            star(X, 1.691, 1.053, 0.082)

    for s in both:
        x = s * 1.314
        box(x, 0.57, 0.91, 1.352, 1.14, 0.478, accent)
        for j in both:
            window(x + j * 0.304, 0.236, 1.188, 0.491, 0.864, False, True)
        garden(x, 0.23, 1.295, 1.203)
        for j in range(6):
            X = x + (j - 2.5) * 0.246
            face(
                [
                    (X - 0.116, 1.218, 1.417),
                    (X + 0.116, 1.218, 1.417),
                    (X + 0.116, 2.219, 0.532),
                    (X - 0.116, 2.219, 0.532),
                ],
                "61c6b7",
                "Crystal",
            )
            face(
                [
                    (X - 0.124, 1.222, 1.422),
                    (X - 0.103, 1.222, 1.422),
                    (X - 0.103, 2.225, 0.535),
                    (X - 0.124, 2.225, 0.535),
                ],
                brass,
                "Gilt",
            )
        for j in range(4):
            box(x, 1.222 + j * 0.334, 1.422 - j * 0.296, 1.487, 0.035, 0.039, brass, "Gilt")
        box(s * 0.571, 2.496, 1.338, 0.096, 1.016, 0.094, nut)
    wheel_window(0, 3.365, 1.469, 0.383, True)
    window(0, 2.253, 1.367, 0.675, 0.607)
    star(0, 3.968, 1.4, 0.117)
    turn(0, 4.47, 1.336, [(-0.054, 0.071), (0.12, 0.068), (0.341, 0.009)], brass, "Gilt", 7)


def assemble(name, data):
    # One indexed mesh per address, partitioned only by the shared surface finishes.
    verts = []
    faces = []
    colors = []
    slots = []
    uv = []
    lookup = {}
    for slot, (mat, polys) in enumerate(data.items()):
        for ps, c, tex in polys:
            ids = []
            for x, y, z in ps:
                p = (x, -z, y)
                key = p, c
                if key not in lookup:
                    lookup[key] = len(verts)
                    verts.append(p)
                    colors.append((*[v / 255 for v in bytes.fromhex(c)], 1))
                ids.append(lookup[key])
            if len(set(ids)) != len(ids):
                continue
            faces.append(ids)
            slots.append(slot)
            uv.extend(tex or [(0, 0)] * len(ids))
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(verts, [], faces)
    for m in data:
        mesh.materials.append(surface(m))
    mesh.polygons.foreach_set("material_index", np.asarray(slots, dtype=np.int32))
    layer = mesh.uv_layers.new()
    layer.data.foreach_set("uv", np.asarray(uv, dtype=np.float32).ravel())
    tint = mesh.color_attributes.new(name="Paint", type="BYTE_COLOR", domain="POINT")
    tint.data.foreach_set("color_srgb", np.asarray(colors, dtype=np.float32).ravel())
    mesh.update()
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    return obj


def verify(path):
    raw = path.read_bytes()
    doc = json.loads(raw[20 : 20 + struct.unpack_from("<I", raw, 12)[0]])
    roots = [doc["nodes"][j] for j in doc["scenes"][doc["scene"]]["nodes"]]
    assert {n["name"] for n in roots} == set(plans) and len(roots) == 6
    assert all("uri" not in a for a in doc["buffers"])
    assert all(i["mimeType"] in ("image/jpeg", "image/png") and "bufferView" in i for i in doc["images"])
    print("GLB", len(raw), "bytes", len(doc["images"]), "images", doc.get("extensionsUsed"))
    for node in roots:
        assert not {"translation", "rotation", "scale", "matrix", "children"}.intersection(node)
        parts = doc["meshes"][node["mesh"]]["primitives"]
        acc = [doc["accessors"][p["attributes"]["POSITION"]] for p in parts]
        low = np.min([a["min"] for a in acc], axis=0)
        high = np.max([a["max"] for a in acc], axis=0)
        tris = sum(doc["accessors"][p["indices"]]["count"] for p in parts) // 3
        print(node["name"], len(parts), tris, low, high, flush=True)
        assert all("COLOR_0" in p["attributes"] for p in parts)
        assert np.all(low >= [-2.18, 0, -1.7]) and np.all(high <= [2.18, 5.4, 1.6]) and low[1] == 0
        provenance[node["name"]].update(min=low.tolist(), max=high.tolist(), triangles=tris, draws=len(parts))
    (out / "sources.json").write_text(json.dumps(provenance, indent=2) + "\n")


def preview(path):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=str(path))
    scene = bpy.context.scene
    for i, key in enumerate(plans):
        obj = bpy.data.objects[key]
        # Raycast each plank at foot and waist heights on the re-imported GLB.
        for plank in range(-4, 5):
            for h in (0.012, 0.303, 0.502, 0.758, 0.986):
                hit, point, _, _ = obj.ray_cast((plank * 0.093, -2, h), (0, 1, 0))
                assert hit and abs(point.y + 1.34) < 0.0001, (key, plank, h, point)
        print(key, "clear entrance", flush=True)
        obj.location = ((i % 3 - 1) * 4.805, 0, 5.68 if i < 3 else 0)
    bpy.ops.object.camera_add(location=(0, -32, 9.477))
    scene.camera = bpy.context.object
    scene.camera.rotation_euler = (
        (Vector((0, 0, 5.525)) - scene.camera.location).to_track_quat("-Z", "Y").to_euler()
    )
    scene.camera.data.type = "ORTHO"
    scene.camera.data.ortho_scale = 15.64
    bpy.ops.object.light_add(type="SUN")
    sun = bpy.context.object
    sun.data.energy = 3.65
    sun.data.color = (1, 0.805, 0.638)
    sun.data.angle = 0.18
    sun.rotation_euler = Vector((-0.73, 1, -1.03)).to_track_quat("-Z", "Y").to_euler()
    scene.world = bpy.data.worlds.new("Morning")
    tree = scene.world.node_tree
    bg = tree.nodes.get("Background")
    bg.inputs[0].default_value = (0.69, 0.811, 1, 1)
    bg.inputs[1].default_value = 0.665
    sky = tree.nodes.new("ShaderNodeBackground")
    sky.inputs[0].default_value = (0.058, 0.115, 0.142, 1)
    mix = tree.nodes.new("ShaderNodeMixShader")
    tree.links.new(tree.nodes.new("ShaderNodeLightPath").outputs["Is Camera Ray"], mix.inputs[0])
    tree.links.new(bg.outputs[0], mix.inputs[1])
    tree.links.new(sky.outputs[0], mix.inputs[2])
    tree.links.new(mix.outputs[0], tree.nodes.get("World Output").inputs[0])
    scene.render.engine = "CYCLES"
    scene.cycles.samples = 5
    scene.cycles.max_bounces = 2
    scene.cycles.use_denoising = True
    scene.view_settings.view_transform = "Standard"
    scene.render.resolution_x = 1800
    scene.render.resolution_y = 1360
    scene.render.resolution_percentage = 100
    scene.render.filepath = str(out / "streets.png")
    bpy.ops.render.render(write_still=True)


houses = {}
for build in (mill, forge, library, cottage, observatory, glasshouse):
    name = build.__name__
    _, _, roof, accent, plaster = plans[name]
    batches = defaultdict(list)
    repurpose()
    build()
    entry()
    houses[name] = batches

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.context.preferences.filepaths.save_version = 0
for name, data in houses.items():
    assemble(name, data)
path = out / "streets.glb"
bpy.ops.export_scene.gltf(
    filepath=str(path),
    export_format="GLB",
    export_yup=True,
    export_vertex_color="ACTIVE",
    export_image_format="JPEG",
    export_jpeg_quality=84,
    export_animations=False,
)
verify(path)
# Space editable buildings apart in the authoring scene only.
for i, key in enumerate(plans):
    bpy.data.objects[key].location = ((i % 3 - 1) * 5, (i // 3) * -5, 0)
bpy.ops.wm.save_as_mainfile(filepath=str(out / "streets.blend"), compress=True)
preview(path)
