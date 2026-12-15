"""Build Bramblewick's open-front guild library from the AnyRPG CC0 kit in Blender."""

from collections import defaultdict
from hashlib import sha256
from math import cos, pi, sin, tau
from pathlib import Path
from random import Random
import sys

import bpy
import numpy as np
from mathutils import Vector

sources, output = (
    Path(item).resolve() for item in sys.argv[sys.argv.index("--") + 1 :]
)
output.mkdir(exist_ok=True, parents=True)
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
rng = Random(719)
wood = "a5592b"
walnut = "65341f"
bronze = "d9882f"
gold = "ffc865"
dark = "391c1c"
stone = "b8967b"
cream = "ffe1a3"
light = "ffbb4b"
teal = "166474"
materials = {}
images = {}
batches = defaultdict(lambda: ([], [], [], []))
section = "Gallery"


def load(name, digest):
    path = sources / (name + ".blend")
    if sha256(path.read_bytes()).hexdigest() != digest:
        raise ValueError(f"Check the original file for {name}")
    with bpy.data.libraries.load(str(path), link=False) as (src, dst):
        dst.objects = [
            o
            for o in src.objects
            if o.startswith(
                ("HouseMedium", "ChimneyHearth", "Door2", "WindowOut4Yellow")
            )
        ]
    for obj in dst.objects:
        scene.collection.objects.link(obj)
    bpy.context.view_layer.update()
    return {obj.name: obj for obj in dst.objects}


house = load(
    "housemedium", "1591da942d7a5444fa6c504c45523c14658915cc7a30a85a59f1b3e4111bbec8"
)
doors = load(
    "medievaldoors", "88d8df9cb442ffd854b308fdbaac4929a24ef89e44398316d20f5a96c714ca3b"
)
windows = load(
    "medievalwindows",
    "a5a6236dc809703b782053ddcb55a4e3f278bfe4b7e43c171e9b8767187f3e7d",
)


def grain(name, source, strength):
    original = bpy.data.images[source]
    original.scale(512, 512)
    pixels = np.array(original.pixels[:], dtype=np.float32).reshape((-1, 4))
    lum = np.sqrt(np.maximum(pixels[:, :3].mean(axis=1), 0.0))
    ink = np.clip((lum - lum.mean()) / max(lum.std(), 0.01), -2.6, 2.6)
    pixels[:, :3] = np.clip(0.74 + strength * ink[:, None], 0.14, 1)
    texture = bpy.data.images.new(
        name, width=512, height=512, alpha=False, float_buffer=False
    )
    texture.colorspace_settings.name = "sRGB"
    texture.pixels.foreach_set(pixels.flatten())
    texture.pack()
    images[name] = texture


for key, image, contrast in (
    ("Oak", "Wood.jpg", 0.15),
    ("Blocks", "GreyBricks2.jpg", 0.16),
    ("Lime", "Plaster.jpg", 0.095),
    ("Shingles", "RoofTiles.jpg", 0.21),
):
    grain(key, image, contrast)


def surface(name):
    if name in materials:
        return materials[name]
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    tree = mat.node_tree
    shader = tree.nodes.get("Principled BSDF")
    tint = tree.nodes.new("ShaderNodeVertexColor")
    tint.layer_name = "Patina"
    color = tint.outputs[0]
    if name in images:
        tex = tree.nodes.new("ShaderNodeTexImage")
        tex.image = images[name]
        mix = tree.nodes.new("ShaderNodeMixRGB")
        mix.blend_type = "MULTIPLY"
        mix.inputs[0].default_value = 1
        tree.links.new(tex.outputs[0], mix.inputs[1])
        tree.links.new(color, mix.inputs[2])
        color = mix.outputs[0]
    tree.links.new(color, shader.inputs["Base Color"])
    shader.inputs["Roughness"].default_value = 0.48 if name == "Gilt" else 0.83
    if name == "Gilt":
        shader.inputs["Metallic"].default_value = 0.28
    if name == "Glass":
        shader.inputs["Emission Color"].default_value = (1, 0.39, 0.048, 1)
        shader.inputs["Emission Strength"].default_value = 1.4
    materials[name] = mat
    return mat


def rgb(tint):
    return tuple(i / 255 for i in bytes.fromhex(tint))


def face(coords, tint, material="Paint", uv=None, shade=1):
    verts, faces, colors, coords_uv = batches[section, material]
    faces.append(tuple(range(len(verts), len(verts) + len(coords))))
    verts.extend(coords)
    color = rgb(tint)
    colors.extend(
        [tuple(min(1, max(0.0, val * shade)) for val in color) + (1,)] * len(coords)
    )
    if material in images:
        if uv is None:
            a, b, c = map(Vector, coords[:3])
            u = (b - a).normalized()
            v = u.cross(c - a).normalized().cross(u)
            uv = [(u.dot(Vector(p)) * 1.2, v.dot(Vector(p)) * 1.8) for p in coords]
        coords_uv.extend(uv)


def install(obj, transform, front=None, overrides=None):
    mesh = obj.data
    uv = mesh.uv_layers.active
    for poly in mesh.polygons:
        points = [obj.matrix_world @ mesh.vertices[i].co for i in poly.vertices]
        if front is not None and max(p.y for p in points) <= front:
            continue
        source = mesh.materials[poly.material_index].name.split(".")[0]
        style, tone = (overrides or {}).get(source, ("Oak", wood))
        coords = [transform(*p) for p in points]
        face(
            coords,
            tone,
            style,
            [tuple(uv.data[i].uv) for i in poly.loop_indices] if uv else None,
        )


def frame(x, y, z):
    height = (
        0.22
        + min(z, 5.26) * 0.61
        + max(0, min(z, 7.75) - 5.26) * 0.24
        + max(0, z - 7.75) * 0.43
    )
    return x * 0.817, y * 0.48 + 0.105, height


def kit():
    global section
    section = "AnyRPG • half timber shell"
    finishes = {
        "Wood": ("Oak", "894529"),
        "RoofTiles": ("Shingles", "c65129"),
        "Plaster": ("Lime", "ffd487"),
        "GreyBrick2": ("Blocks", stone),
    }
    for part in (
        "Floor",
        "FloorMid",
        "StairsLower",
        "RailingMid",
        "StairUpper",
        "FloorUpper",
        "BeamsLower",
        "BeamsMiddle",
        "WallsLower",
        "WallsMid",
        "WallsUpper2",
        "BeamsUpper2",
        "SeparatorLower",
        "SeparatorUpper",
        "SeparatorUpper.001",
        "Roof2",
        "RoofFrame2",
    ):
        cut = (
            -0.50
            if part in ("BeamsLower", "BeamsMiddle", "WallsLower", "WallsMid")
            else None
        )
        install(house["HouseMedium" + part], frame, cut, finishes)
    install(
        house["ChimneyHearth"],
        lambda x, y, z: (0.45 * x - 1.15, 0.51 * y, z * 0.53),
        overrides=finishes,
    )
    section = "Stone threshold"
    for obj in doors.values():
        install(
            obj,
            lambda x, y, z: (x * 0.52, y * 0.52 + 0.048, z * 0.52 + 0.20),
            overrides={
                "Stone": ("Blocks", "d6a776"),
                "DoorType1_1": ("Oak", "9a4d27"),
                "RustedMetal": ("Gilt", gold),
            },
        )
    for x in (-2.16, 2.16):
        for obj in windows.values():
            install(
                obj,
                lambda u, v, w: (x + (u - 4) * 0.86, 0.61 + v * 0.68, w * 0.84 - 0.86),
                overrides={
                    "WindowYellow1": ("Glass", light),
                    "DarkPlaster": ("Oak", walnut),
                },
            )


kit()
for obj in list(scene.objects):
    bpy.data.objects.remove(obj, do_unlink=True)


def beam(a, b, width, depth, color=wood, material="Oak"):
    a, b = Vector(a), Vector(b)
    d = (b - a).normalized()
    v = d.cross(
        Vector((0, 1, 0)) if abs(d.y) < 0.99 else Vector((0, 0, 1))
    ).normalized()
    u = d.cross(v)
    offsets = [
        v * (i * width / 2) + u * (j * depth / 2)
        for i, j in ((-1, -1), (1, -1), (1, 1), (-1, 1))
    ]
    bottom = [a + p for p in offsets]
    top = [b + p for p in offsets]
    face(bottom[::-1], color, material, shade=0.78)
    face(top, color, material)
    for i in range(4):
        face(
            [bottom[i - 1], bottom[i], top[i], top[i - 1]],
            color,
            material,
            shade=0.93 if i % 2 else 1,
        )


def box(x, y, z, w, d, h, color=wood, material="Oak"):
    beam((x, y, z - h / 2), (x, y, z + h / 2), w, d, color, material)


def turned(x, y, z, profile, color=bronze, material="Gilt", n=8):
    rings = [
        [(x + r * cos(i * tau / n), y + r * sin(i * tau / n), z + h) for i in range(n)]
        for h, r in profile
    ]
    for bot, top in zip(rings, rings[1:]):
        for i in range(n):
            face([bot[i - 1], bot[i], top[i], top[i - 1]], color, material)
    face(rings[-1], color, material)
    face(rings[0][::-1], color, material)


def arc(x, y, z, rx, rz, w, d, tint, mat="Oak", start=0, end=pi, count=18):
    line = [
        (x + rx * cos(a), y, z + rz * sin(a))
        for a in np.linspace(start, end, count + 1)
    ]
    for a, b in zip(line, line[1:]):
        beam(a, b, w, d, tint, mat)


def lantern(x, y, z, size=1):
    def part(profile, col, mat):
        turned(x, y, z, [(h * size, r * size) for h, r in profile], col, mat, 6)

    part([(-0.18, 0.018), (-0.12, 0.091), (-0.09, 0.092)], bronze, "Gilt")
    part([(-0.09, 0.071), (0.061, 0.091)], "ffed85", "Glass")
    part(
        [(0.061, 0.113), (0.096, 0.118), (0.15, 0.042), (0.194, 0.019)], walnut, "Gilt"
    )
    for sign in (-1, 1):
        beam(
            (x + sign * 0.069 * size, y - 0.04 * size, z - 0.095 * size),
            (x + sign * 0.091 * size, y - 0.042 * size, z + 0.071 * size),
            0.013,
            0.019,
            dark,
            "Gilt",
        )
    for h in (-0.085, 0.057, 0.1):
        part([(h, 0.093), (h + 0.017, 0.1)], gold, "Gilt")


def blooms(x, y, z, span, count):
    for _ in range(count):
        u, v, w = (
            x + rng.uniform(-span, span),
            y + rng.uniform(-0.066, 0.006),
            z + rng.uniform(-0.04, 0.096),
        )
        r = rng.uniform(0.045, 0.105)
        a = rng.uniform(-pi, pi)
        for j in range(3):
            leaf = rng.choice(("337435", "6b9230", "adc43e", "2b6037"))
            b = a + j * 2.06
            face(
                [
                    (u, v, w),
                    (u + 0.36 * r * cos(b - 1), v - 0.035, w + 0.6 * r * sin(b - 1)),
                    (u + 1.15 * r * cos(b), v - 0.025, w + r * sin(b)),
                    (u + 0.55 * r * cos(b + 1), v, w + 0.48 * r * sin(b + 1)),
                ],
                leaf,
            )
        if rng.random() > 0.51:
            continue
        petal = rng.choice(("ff5085", "ed2641", "ff7d9e", "ff4f65", "fff5db", "ffaecc"))
        radius = rng.uniform(0.032, 0.067)
        for k in range(5):
            b = a + tau * k / 5

            def point(t, s):
                return (
                    u + radius * cos(t) * s,
                    v - 0.062 - 0.028 * s,
                    w + radius * sin(t) * s,
                )

            face(
                [
                    point(b, 0),
                    point(b - 0.42, 0.77),
                    point(b, 1),
                    point(b + 0.42, 0.77),
                ],
                petal,
            )
        face(
            [
                (u - 0.016, v - 0.093, w - 0.009),
                (u + 0.016, v - 0.093, w - 0.009),
                (u, v - 0.093, w + 0.016),
            ],
            gold,
        )


def planter(x, y, z, w):
    box(x, y, z, w, 0.22, 0.16, walnut)
    for level in (-0.065, 0.065):
        box(x, y, z + level, w + 0.04, 0.236, 0.023, bronze, "Gilt")
    blooms(x, y - 0.117, z + 0.097, w * 0.49, int(47 * w))


def lancet(x, y, z, width, height):
    rad = width / 2
    centre = z + height - rad
    box(x, y + 0.045, z + (height - rad) / 2, width, 0.05, height - rad, light, "Glass")
    for i in range(12):
        a, b = i * pi / 12, (i + 1) * pi / 12
        face(
            [
                (x, y + 0.019, centre),
                (x + rad * cos(a), y + 0.019, centre + rad * sin(a)),
                (x + rad * cos(b), y + 0.019, centre + rad * sin(b)),
            ],
            cream,
            "Glass",
        )
    for r, w, c in [(rad, 0.073, walnut), (rad - 0.035, 0.022, bronze)]:
        arc(x, y, centre, r, r, w, 0.082, c, count=12)
    for dx in (-rad, -rad * 0.5, 0, rad * 0.5, rad):
        h = height - rad + (rad * rad - dx * dx) ** 0.5
        box(x + dx, y, z + h / 2, 0.074 if abs(dx) == rad else 0.023, 0.08, h, walnut)
    for dz in (0.32, 0.66):
        box(x, y - 0.012, z + dz * height, width, 0.08, 0.026, walnut)
    box(x, y - 0.006, z, width + 0.14, 0.19, 0.078)


def gable(x, y, z, radius, rise):
    peak = z + rise
    face([(x - radius, y, z), (x + radius, y, z), (x, y, peak)], cream, "Lime")
    for s in (-1, 1):
        u = x + s * radius
        face(
            [(x, y, peak), (u, y, z), (u, y + 1.1, z), (x, y + 1.1, peak)],
            "d45f33",
            "Shingles",
            [(0, 1), (1, 1), (1, 0), (0, 0)],
        )
        for j in range(7):
            t = j / 7
            beam(
                (x + s * radius * t, y - 0.026, peak - rise * t),
                (x + s * radius * (t + 0.16), y - 0.026, peak - rise * (t + 0.16)),
                0.165,
                0.175,
                rng.choice(("b84b24", "de632c", "ff8741", "c44c21")),
            )
        beam(
            (x, y - 0.126, peak),
            (u + s * 0.08, y - 0.126, z - 0.071),
            0.10,
            0.16,
            walnut,
        )
        beam(
            (x, y - 0.212, peak),
            (u + s * 0.08, y - 0.212, z - 0.071),
            0.022,
            0.04,
            gold,
            "Gilt",
        )
        beam(
            (x + s * 0.64 * radius, y - 0.038, z - 0.04),
            (x + s * 0.32 * radius, y - 0.038, z + rise * 0.55),
            0.073,
            0.11,
            wood,
        )
    box(x, y - 0.055, z + rise / 2, 0.082, 0.167, rise, walnut)
    turned(
        x,
        y - 0.151,
        peak,
        [(0, 0.093), (0.052, 0.105), (0.137, 0.029), (0.218, 0.016)],
        bronze,
    )


def partition(x):
    for z in (0.23, 1.84):
        box(x, -0.246, z + 0.798, 0.14, 0.26, 1.6, walnut)
        box(x, -0.389, z + 0.78, 0.086, 0.04, 1.2, wood)
        for dz, width in (
            (0.064, 0.217),
            (0.155, 0.19),
            (1.21, 0.209),
            (1.31, 0.227),
            (1.456, 0.236),
        ):
            box(x, -0.297, z + dz, width, 0.31, 0.067, wood)
            box(x, -0.303, z + dz + 0.039, width + 0.013, 0.32, 0.013, bronze, "Gilt")
        lantern(x, -0.514, z + 0.887, 0.95)


def books(x, y, z, width, levels):
    for s in (-1, 1):
        box(
            x + s * width / 2, y, z + 0.143 * levels, 0.061, 0.26, 0.29 * levels, walnut
        )
    box(x, y + 0.124, z + 0.14 * levels, width, 0.033, 0.29 * levels, dark)
    for row in range(levels + 1):
        h = z + row * 0.286
        box(x, y, h, width + 0.08, 0.28, 0.032, "9e6034")
        if row < levels:
            u = x - width / 2 + 0.034
            while u < x + width / 2 - 0.088:
                w = rng.uniform(0.039, 0.084)
                height = rng.uniform(0.153, 0.246)
                col = rng.choice(
                    (
                        "b94a24",
                        "28696b",
                        "95334a",
                        "dda348",
                        "344770",
                        "67712d",
                        "8c5530",
                    )
                )
                box(
                    u + w / 2,
                    y,
                    h + 0.016 + height / 2,
                    w - 0.006,
                    0.216,
                    height,
                    col,
                    "Paint",
                )
                for dz in (0.04, height - 0.015):
                    box(
                        u + w / 2,
                        y - 0.108,
                        h + dz,
                        w - 0.005,
                        0.009,
                        0.009,
                        gold,
                        "Gilt",
                    )
                u += w


def table(x, y, z, w):
    for s in (-1, 1):
        turned(
            x + s * (w / 2 - 0.09),
            y,
            z,
            [(0, 0.063), (0.075, 0.063), (0.1, 0.041), (0.285, 0.054), (0.339, 0.075)],
            walnut,
            "Oak",
        )
    box(x, y, z + 0.292, w, 0.35, 0.102, walnut)
    box(x, y, z + 0.343, w + 0.059, 0.414, 0.041, "c27a45")
    box(x, y - 0.184, z + 0.301, w - 0.038, 0.014, 0.021, bronze, "Gilt")
    for s in (-1, 1):
        beam(
            (x, y - 0.056, z + 0.385),
            (x + s * 0.165, y - 0.056, z + 0.425),
            0.052,
            0.25,
            cream,
            "Paint",
        )
        for j in range(4):
            box(
                x + s * 0.089,
                y - 0.183,
                z + 0.385 + 0.009 * j,
                0.136,
                0.012,
                0.003,
                "a97039",
            )
    lantern(x + w * 0.35, y, z + 0.46, 0.575)


section = "Coursed foundation"
for j in range(2):
    for i in range(18):
        x = (i - 8.5) * 0.36
        box(
            x,
            -0.256,
            0.061 + 0.118 * j,
            0.352,
            0.32,
            0.11,
            rng.choice((stone, "ae826e", "dbb593")),
            "Blocks",
        )
for i in range(4):
    z, y = 0.031 + i * 0.062, -1.106 + 0.215 * i
    box(0, y, z, 2.12 - i * 0.072, 0.235, 0.062, "d7b393", "Blocks")
    box(0, y, z + 0.02, 1.31, 0.22, 0.034, "9b2635", "Paint")
    for s in (-1, 1):
        box(s * 0.60, y, z + 0.04, 0.019, 0.22, 0.009, gold, "Gilt")

section = "Hammer beams"
for x in (-3.2, -1.08, 1.08, 3.2):
    partition(x)
for z in (0.21, 1.82, 3.425):
    box(0, -0.362, z, 6.59, 0.394, 0.101, walnut)
    box(0, -0.568, z + 0.033, 6.64, 0.042, 0.044, "c57330")
    box(0, -0.568, z - 0.04, 6.54, 0.041, 0.016, gold, "Gilt")
for i, x in enumerate((-2.16, 0, 2.16)):
    section = f"Dormer {i + 1}"
    base, rise = (3.97, 1.071) if i == 1 else (3.79, 0.896)
    gable(x, -0.53 if i == 1 else -0.367, base, 1.274 if i == 1 else 1.06, rise)
    box(x, -0.316, (base + 3.44) / 2, 2.125, 0.28, base - 3.44, "ffcd80", "Lime")
    if i == 1:
        lancet(x, -0.684, 4.008, 0.51, 0.688)
        for s in (-1, 1):
            box(s * 0.54, -0.677, 4.177, 0.217, 0.051, 0.516, teal, "Paint")
            for dx in (-0.086, 0.086):
                box(s * 0.54 + dx, -0.712, 4.177, 0.013, 0.01, 0.513, bronze, "Gilt")
            for t in (-1, 1):
                for q in (-1, 1):
                    beam(
                        (s * 0.54 + t * 0.064, -0.718, 4.17),
                        (s * 0.54, -0.718, 4.17 + 0.109 * q),
                        0.018,
                        0.013,
                        gold,
                        "Gilt",
                    )
        planter(x, -0.801, 4.024, 0.82)
    else:
        lancet(x, -0.49, 3.568, 0.596, 0.765)
        planter(x, -0.589, 3.567, 0.858)

    for level, z in enumerate((0.249, 1.865)):
        section = f"Study {4 + i - level * 3}"
        for j in range(10):
            box(
                x,
                -0.126 + 0.19 * j,
                z,
                1.998,
                0.191,
                0.033,
                rng.choice(("b1753b", "bd7542", "b46b39")),
            )
        for side in (-1, 1):
            box(x + side * 0.99, 0.441, z + 0.66, 0.048, 1.25, 1.295, cream, "Lime")
            for dy in (0.1, 0.82):
                box(x + side * 0.986, dy, z + 0.674, 0.074, 0.072, 1.32, wood)
        box(x, 1.136, z + 0.671, 2.094, 0.09, 1.311, "ffcd7c", "Lime")
        arc(x, -0.347, z + 0.77, 0.942, 0.623, 0.104, 0.19, walnut)
        arc(x, -0.454, z + 0.77, 0.916, 0.581, 0.036, 0.035, "f4c176", "Gilt")
        if i != 1 or level:
            lancet(x, 1.031, z + 0.234, 0.628, 0.99)
            for s in (-1, 1):
                books(x + s * 0.671, rng.uniform(0.4, 0.795), z + 0.026, 0.49, 4)
            table(x + (0.168 if i == 2 else -0.158), 0.016, z, 0.913)
            for side in (-1, 1):
                u = x + side * 0.71
                for j in range(3):
                    box(u, -0.40, z + 0.096 + 0.135 * j, 0.47, 0.083, 0.047, wood)
                for j in range(4):
                    turned(
                        u + 0.126 * (j - 1.5),
                        -0.4,
                        z,
                        [
                            (0, 0.037),
                            (0.12, 0.042),
                            (0.173, 0.023),
                            (0.24, 0.043),
                            (0.351, 0.031),
                        ],
                        walnut,
                        "Oak",
                        5,
                    )
            planter(x + (0.663 if i != 2 else -0.663), -0.59, z + 0.192, 0.493)
            for s in (-1, 1):
                beam(
                    (x + s * 0.535, -0.102, z + 1.27),
                    (x + s * 0.535, -0.102, z + 0.986),
                    0.023,
                    0.025,
                    bronze,
                    "Gilt",
                )
                lantern(x + s * 0.535, -0.102, z + 0.91, 0.755)
        else:
            for s in (-1, 1):
                lancet(s * 0.69, 0.038, z + 0.264, 0.336, 0.665)
                planter(s * 0.69, -0.317, z + 0.188, 0.438)
        for s in (-1, 1):
            blooms(x + s * 0.888, -0.481, z + 1.137, 0.103, 10)
section = "Masonry and eaves"
for s in (-1, 1):
    for i in range(29):
        x = s * (1.13 + 0.07 * i)
        z = 3.423 - 0.138 * sin(i * 0.11)
        blooms(x, -0.588, z, 0.048, 5)
    for z in (0.167, 1.764):
        planter(s * 2.84, -0.541, z, 0.691)
    for i in range(14):
        blooms(s * (3.211 + 0.058 * cos(i / 3)), -0.366, 3.442 - 0.112 * i, 0.058, 5)
for s in (-1, 1):
    x = s * 1.004
    turned(
        x,
        -1.03,
        0,
        [
            (0, 0.118),
            (0.163, 0.127),
            (0.179, 0.087),
            (0.494, 0.065),
            (0.53, 0.11),
            (0.597, 0.079),
        ],
        walnut,
        "Oak",
    )
    lantern(x, -1.03, 0.793, 1.31)
    beam((x, -1.03, 0.52), (s * 0.851, -0.438, 0.766), 0.092, 0.126)
    blooms(x, -1.144, 0.286, 0.183, 22)


def assemble():
    for (label, key), (verts, faces, colors, uv) in batches.items():
        mesh = bpy.data.meshes.new(label)
        mesh.from_pydata(verts, [], faces)
        mesh.materials.append(surface(key))
        if uv:
            layer = mesh.uv_layers.new()
            layer.data.foreach_set("uv", np.asarray(uv, dtype=np.float32).ravel())
        color = mesh.color_attributes.new(
            name="Patina", type="BYTE_COLOR", domain="POINT"
        )
        color.data.foreach_set(
            "color_srgb", np.asarray(colors, dtype=np.float32).ravel()
        )
        mesh.update()
        obj = bpy.data.objects.new(label + " • " + key, mesh)
        scene.collection.objects.link(obj)


assemble()
bpy.ops.outliner.orphans_purge(do_recursive=True)
bpy.context.preferences.filepaths.save_version = 0
bpy.ops.wm.save_as_mainfile(filepath=str(output / "house.blend"), compress=True)
bpy.ops.export_scene.gltf(
    filepath=str(output / "house.glb"),
    export_format="GLB",
    export_yup=True,
    export_image_format="JPEG",
    export_jpeg_quality=85,
    export_vertex_color="ACTIVE",
)
