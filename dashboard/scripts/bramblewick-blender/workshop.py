"""Build the Bramblewick bindery in Blender 5.2.
blender -b --factory-startup --disable-autoexec --python-exit-code 1 -P workshop.py -- MODELS OUTPUT

CC0 by AnyRPG, https://opengameart.org/content/medieval-{tavern-interior,windows-interiors,doors-interiors}
Use the three original Blend downloads. Only append data, never run their scripts.
All construction coordinates are Three.js metres. The room opens toward +Z.
"""

from collections import defaultdict
from functools import lru_cache
from math import cos, sin, pi, tau, radians
from pathlib import Path
from random import Random
import hashlib
import sys
import time

import bpy
import numpy as np
from mathutils import Vector, Matrix
from mathutils.bvhtree import BVHTree

start = time.monotonic()
models, output = map(Path, sys.argv[sys.argv.index("--") + 1 :])
output.mkdir(exist_ok=True, parents=True)
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
rng = Random(6845)
pick, roll = rng.choice, rng.uniform
sources = {
    "tavern": (
        "84643cb209077aa026bf98a868ff97b127f6fcd54ba287f882dfbbd28e9d1741",
        ["UpperRailing", "Floor"],
    ),
    "windows": (
        "a5a6236dc809703b782053ddcb55a4e3f278bfe4b7e43c171e9b8767187f3e7d",
        ["WindowCircleFrame", "WindowHalfRoundFrame"],
    ),
    "doors": ("88d8df9cb442ffd854b308fdbaac4929a24ef89e44398316d20f5a96c714ca3b", ["Door3Frame"]),
}
for key, (digest, names) in sources.items():
    path = models / f"medieval{key}.blend"
    if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        raise ValueError(f"Unexpected AnyRPG source {path}")
    with bpy.data.libraries.load(str(path)) as (src, dst):
        dst.objects = names


# Crop the change in value across the dark source grain for vertex dyeing.
def grain(name, size, contrast):
    image = bpy.data.images[name]
    image.scale(size, size)
    px = np.empty(size * size * 4, np.float32)
    image.pixels.foreach_get(px)
    gray = px.reshape(size, size, 4)[:, :, :3].mean(axis=2)
    return np.clip(0.80 + contrast * (gray - gray.mean()) / gray.std(), 0.29, 1)


def textile():
    # Aubergine field, stepped borders, octagonal medallions and gilt palm leaves.
    y, x = np.mgrid[-1:1:1024j, -1:1:512j]
    x, y = abs(x), abs(y * 2)
    u, v = x, abs(y - 1)
    radius = np.hypot(u, v)
    a = np.arctan2(v, u)
    edge = np.minimum(1 - x, 2 - y)
    pixels = np.zeros((*x.shape, 3))
    pixels[:] = (0.26, 0.155, 0.35)
    gold, peach, red = (0.99, 0.68, 0.26), (1, 0.83, 0.45), (0.54, 0.17, 0.22)

    def paint(mask, color=gold):
        pixels[mask] = color

    paint(edge < 0.17, red)
    paint(edge < 0.134, (0.16, 0.125, 0.25))
    for d in [0.015, 0.041, 0.137, 0.165, 0.194]:
        paint(abs(edge - d) < 0.007)
    paint((abs(edge - 0.088) + abs((np.maximum(x, y - 1) + 0.0625) % 0.125 - 0.0625)) < 0.041, peach)
    r = radius * (1 + 0.065 * np.cos(8 * a))
    paint(r < 0.48, red)
    paint(r < 0.41, (0.2, 0.125, 0.29))
    for d in [0.46, 0.425, 0.36, 0.162, 0.07]:
        paint(abs(r - d) < 0.012, peach)
    paint(radius < 0.29 - 0.112 * np.cos(8 * a))
    paint(radius < 0.227 - 0.092 * np.cos(8 * a), red)
    paint(radius < 0.115, peach)
    paint(abs(radius - 0.608) < 0.008)
    for i in range(9):
        t = (i + 0.45) * pi / 18
        for side in [-1, 1]:
            cx, cy = (radius * np.cos(a - t) - 0.608 - side * 0.047), radius * np.sin(a - t)
            paint(((cx - side * 0.62 * cy) / 0.034) ** 2 + (cy / 0.078) ** 2 < 1, peach)
    paint((abs(u - 0.678) + abs(v - 0.675)) < 0.1)
    paint((abs(u - 0.678) + abs(v - 0.675)) < 0.064, red)
    noise = np.random.default_rng(34).normal(0, 0.045, x.shape)
    return pixels * (1 + noise + 0.04 * np.sin(y * 1200))[:, :, None]


def pack_texture(key, data):
    h, w = data.shape[:2]
    image = bpy.data.images.new(key, width=w, height=h, alpha=False)
    px = np.ones((h, w, 4), np.float32)
    px[:, :, :3] = (data if data.ndim == 3 else data[:, :, None]) ** 2.2
    image.pixels.foreach_set(px.ravel())
    image.filepath_raw = str(output / f"{key}.jpg")
    image.file_format = "JPEG"
    image.save(quality=84)
    image.pack()
    return image


textures = {
    "Oak": pack_texture("Quarter sawn", grain("Wood.jpg", 512, 0.155)),
    "Lime": pack_texture("Sandstone", grain("Stone.jpg", 384, 0.115)),
    "Silk": pack_texture("Bay laurel", textile()),
}
oak, dark, honey, ebony = "Oak.b06538", "Oak.693521", "Oak.d28c48", "Oak.41212a"
gold, gilt, bronze, iron = "Gold.dca448", "Gold.ffd783", "Gold.99521f", "Iron.35222a"
leaf = ["Herbs." + s for s in ["40622a", "71952b", "9cb431", "bfce41", "53792f"]]
flowers = ["Herbs." + s for s in ["ff5f9c", "ffacd9", "fff6d9", "db3890", "ff7998"]]
books = [
    "Hide." + s
    for s in ["b4452c", "533b58", "872639", "368481", "d28934", "775d33", "394264", "9b5121", "477249"]
]
paper = "Hide.ffe5a0"
U, V, W = Vector((1, 0, 0)), Vector((0, 1, 0)), Vector((0, 0, 1))
batches = defaultdict(list)
lamps = []
origin, frame = Vector(), Matrix.Identity(3)


def place(x=0, y=0, z=0, angle=0):
    global origin, frame
    origin, frame = Vector((x, y, z)), Matrix.Rotation(angle, 3, "Y")


def face(mat, vertices, uv=None):
    key, color = mat.split(".")
    points = [origin + frame @ Vector(p) for p in vertices]
    if uv is None and key in textures:
        edges = [points[i] - points[i - 1] for i in range(len(points))]
        along = max(edges, key=lambda v: v.length_squared).normalized()
        across = along.cross(edges[0].cross(edges[1])).normalized()
        du, dv = roll(0, 1), roll(0, 1)
        uv = [(du + across.dot(p) * 0.83, dv + along.dot(p) * 0.66) for p in points]
    batches[key].append((color, points, uv))


def adapted(name, center, dims, mat):
    # Preserve source topology while resizing the old masonry and timber profiles.
    mesh = bpy.data.objects[name].data
    pts = np.array([(v.co.x, v.co.z, -v.co.y) for v in mesh.vertices])
    pts = center + (pts - (pts.max(0) + pts.min(0)) * 0.5) * dims / np.ptp(pts, axis=0)
    for poly in mesh.polygons:
        face(mat, [pts[i] for i in poly.vertices])


def inlay(mat, x, y, z, w, h):
    face(
        mat,
        [
            (x - w / 2, y - h / 2, z),
            (x + w / 2, y - h / 2, z),
            (x + w / 2, y + h / 2, z),
            (x - w / 2, y + h / 2, z),
        ],
    )


def box(mat, x, y, z, w, h, d, angle=0):
    a, b, c = U * w / 2, V * h / 2, W * d / 2
    if angle:
        rot = Matrix.Rotation(angle, 3, "Z")
        a, b = rot @ a, rot @ b
    p = Vector((x, y, z))
    for n, left, r in [(a, b, c), (b, c, a), (c, a, b)]:
        for s in (-1, 1):
            q = p + n * s
            face(mat, [q - left - r * s, q + left - r * s, q + left + r * s, q - left + r * s])


def spindle(mat, x, y, z, profile, sides=8, axis=V):
    axis = axis.normalized()
    u = axis.orthogonal().normalized()
    v = axis.cross(u)
    p = Vector((x, y, z))
    dirs = [cos(i * tau / sides) * u + sin(i * tau / sides) * v for i in range(sides)]
    prev = None
    for height, radius in profile:
        ring = [p + axis * height + direction * radius for direction in dirs]
        if prev:
            for i in range(sides):
                face(mat, [prev[i - 1], prev[i], ring[i], ring[i - 1]])
        else:
            face(mat, ring[::-1])
        prev = ring
    face(mat, prev)


def rod(mat, p, q, r, sides=5):
    vec = Vector(q) - Vector(p)
    spindle(mat, *p, [(0, r), (vec.length, r)], sides, vec)


def arc(mat, x, y, z, rx, ry, width, depth, start=0, end=pi, n=14):
    prev = None
    for i in range(n + 1):
        t = start + (end - start) * i / n
        ring = [
            Vector((x + (rx + dr) * cos(t), y + (ry + dr) * sin(t), z + dz))
            for dr, dz in [(0, 0), (0, depth), (width, depth), (width, 0)]
        ]
        if prev is not None:
            for k in range(4):
                face(mat, [prev[k - 1], prev[k], ring[k], ring[k - 1]])
        prev = ring


def glazing(x, y, z, w, h):
    r = w / 2
    spring = y + h - r
    adapted("Door3Frame", (x, y + h * 0.5, z), (w * 1.22, h + 0.12, 0.072), "Lime.e4b07b")
    box(ebony, x, y + (h - r) / 2, z - 0.03, w, h - r, 0.025)
    for i in range(4):
        for j in range(5):
            u, v = w / 4, (h - r) / 5
            tint = pick(
                ["Azure.ffffff", "Ice.ffffff"] if j > 1 else ["Jade.ffffff", "Ice.ffffff", "Amber.ffffff"]
            )
            inlay(tint, x + (i - 1.5) * u, y + (j + 0.5) * v, z - 0.002, u - 0.012, v - 0.012)
    for i in range(12):
        a, b = pi * i / 12, pi * (i + 1) / 12
        face(
            "Azure.ffffff" if i % 2 else "Ice.ffffff",
            [
                (x, spring, z - 0.01),
                (x + r * cos(a), spring + r * sin(a), z - 0.01),
                (x + r * cos(b), spring + r * sin(b), z - 0.01),
            ],
        )
    adapted("WindowHalfRoundFrame", (x, spring + r * 0.5, z + 0.015), (w * 1.07, r * 1.06, 0.048), dark)
    for i in [-1, 0, 1]:
        box(dark, x + i * r * 0.5, (spring + y) / 2, z + 0.015, 0.027, h - r, 0.047)
        rod(
            bronze,
            (x, spring, z + 0.02),
            (x + cos(pi * (i + 2) / 4) * r, spring + sin(pi * (i + 2) / 4) * r, z + 0.02),
            0.013,
        )
    for side in [-1, 1]:
        arc(gold, x + side * r * 0.5, spring - r * 0.44, z + 0.035, r * 0.47, r * 0.66, 0.017, 0.015, n=8)
    box(honey, x, y - 0.02, z + 0.025, w * 1.3, 0.077, 0.105)


def pendant(x, y, z, scale, top):
    lamps.append((origin + frame @ Vector((x, y, z)), scale))
    rod(iron, (x, y + 0.2 * scale, z), (x, top, z), 0.012)

    def turn(mat, *levels):
        spindle(mat, x, y, z, [(a * scale, b * scale) for a, b in levels], 6)

    turn("Flame.ffffff", (-0.157, 0.09), (0.135, 0.137))
    turn(bronze, (0.122, 0.162), (0.156, 0.162), (0.224, 0.058), (0.275, 0.028))
    turn(gilt, (0.118, 0.163), (0.136, 0.164))
    turn(gold, (-0.26, 0.018), (-0.194, 0.055), (-0.159, 0.121), (-0.131, 0.122))
    turn(gilt, (-0.144, 0.121), (-0.121, 0.119))
    for i in range(6):
        a = i * tau / 6
        rod(
            dark,
            (x + cos(a) * 0.106 * scale, y - 0.13 * scale, z + sin(a) * 0.106 * scale),
            (x + cos(a) * 0.142 * scale, y + 0.135 * scale, z + sin(a) * 0.142 * scale),
            0.011 * scale,
            4,
        )


def bouquet(x, y, z, r, count):
    for _ in range(count):
        a = roll(0, tau)
        p = Vector(
            (x + r * roll(0.3, 1) * cos(a), y + r * roll(-0.38, 0.42), z + r * roll(0.3, 1) * sin(a))
        )
        q = p + Vector((cos(a), roll(-1, 0.74), sin(a))) * roll(0.068, 0.15)
        mid = (p + q) / 2
        delta = Vector((-sin(a), 0, cos(a))) * roll(0.024, 0.047)
        face(pick(leaf), [p, mid + delta, q, mid - delta])
        root = Vector((x, y, z))
        stem = Vector((-0.006 * sin(a), 0.004, 0.006 * cos(a)))
        face("Herbs.506121", [root, p + 2 * stem, p])
        if rng.random() < 0.38:
            bloom = p + Vector((0, 0.062, 0.026))
            face("Herbs.638231", [p, p + 0.01 * U, bloom])
            size = roll(0.027, 0.065)
            tint = pick(flowers)
            for j in range(5):
                t = tau * j / 5
                u = Vector((cos(t), sin(t), 0.32)) * size
                v = Vector((-sin(t), cos(t), 0)) * size * 0.42
                face(tint, [bloom, bloom + u * 0.68 - v, bloom + u, bloom + u * 0.68 + v])
            face(
                "Herbs.ffdc47",
                [bloom + Vector((cos(t), sin(t), 0.44)) * size * 0.32 for t in (0, 1.57, 3.14, 4.71)],
            )


def swag(x, y, z, length):
    for i in range(3):
        p = Vector((x + roll(-0.12, 0.12), y, z + roll(-0.07, 0.065)))
        for j in range(4 - i):
            q = p + Vector((roll(-0.073, 0.073), -length / 4, roll(-0.01, 0.046)))
            rod("Herbs.547332", p, q, 0.009, 3)
            bouquet(*q, 0.055, 6)
            p = q


def vessel(x, y, z, h):
    mat = pick(["Ceramic.357373", "Ceramic.428878", "Ceramic.d56737", "Ceramic.e7b66e", "Ceramic.645185"])
    spindle(
        mat,
        x,
        y,
        z,
        [
            (h * t, h * r)
            for t, r in [(0, 0.205), (0.12, 0.31), (0.51, 0.35), (0.74, 0.16), (0.92, 0.14), (1, 0.175)]
        ],
        7,
    )
    spindle(gold, x, y, z, [(h * 0.86, h * 0.18), (h * 0.94, h * 0.18)], 7)
    spindle(honey, x, y, z, [(h, h * 0.108), (h * 1.1, h * 0.13)], 6)


def volumes(x, y, z, width, height):
    end = x + width
    while x < end - 0.054:
        w = min(roll(0.047, 0.117), end - x)
        h = roll(0.61, 0.985) * height
        c = x + w / 2
        dz = roll(-0.016, 0)
        box(pick(books), c, y + h / 2, z + dz - 0.058, w - 0.004, h, 0.116)
        for yp in [0.18, 0.84]:
            inlay(gold, c, y + h * yp, z + dz + 0.003, w * 0.91, 0.011)
        if w > 0.079:
            inlay(paper, c, y + h * 0.64, z + dz + 0.003, w * 0.63, 0.035)
        x += w


def stack(x, y, z, n):
    for i in range(n):
        w = roll(0.24, 0.36)
        tint = pick(books)
        dx = x + roll(-0.04, 0.04)
        box(paper, dx, y + 0.033, z, w, 0.054, 0.204)
        for h in [0.005, 0.06]:
            box(tint, dx, y + h, z, w + 0.01, 0.012, 0.215)
        box(tint, dx - w * 0.5, y + 0.033, z, 0.02, 0.058, 0.216)
        y += 0.066


def library(x, z, width):
    box(ebony, x, 1.2, z - 0.146, width, 2.39, 0.03)
    for side in [-1, 1]:
        dx = x + side * (width / 2 - 0.044)
        box(oak, dx, 1.19, z - 0.058, 0.089, 2.38, 0.18)
        box(honey, dx, 1.19, z + 0.04, 0.037, 2.33, 0.027)
        for y in [0.18, 0.76, 2.23]:
            box(gold, dx, y, z + 0.053, 0.095, 0.045, 0.036)
    for i in range(6):
        y = 0.31 + i * 0.391
        box(oak, x, y, z - 0.051, width, 0.053, 0.178)
        box(honey, x, y + 0.014, z + 0.039, width, 0.018, 0.023)
        if i == 5:
            break
        w = width - 0.202
        reserve = 0.39 if i % 2 == 0 else 0
        volumes(x - w / 2, y + 0.027, z, w - reserve, 0.327)
        if reserve:
            for j in range(2):
                vessel(x + w / 2 - 0.1 - j * 0.19, y + 0.027, z - 0.059, roll(0.173, 0.277))
    for y, h, extra in [(0.145, 0.29, 0.02), (2.34, 0.116, 0.027), (2.423, 0.055, 0.09)]:
        box(oak, x, y, z - 0.053, width + extra, h, 0.193)
    box(gold, x, 2.38, z + 0.048, width + 0.06, 0.017, 0.021)


def apothecary(side):
    # Deep drawers and brass pulls, with a chartmaker's armillary on one side.
    box(dark, 0, 0.412, 0.236, 2.36, 0.824, 0.436)
    for i in range(5):
        x = (i - 2) * 0.454
        for j in range(3):
            y = 0.214 + j * 0.228
            box(oak, x, y, 0.462, 0.428, 0.202, 0.048)
            box(dark, x, y, 0.492, 0.34, 0.131, 0.018)
            box(honey, x, y, 0.505, 0.305, 0.104, 0.012)
            spindle(gold, x, y, 0.509, [(0, 0.03), (0.023, 0.021), (0.046, 0.038)], 7, W)
    for x in [-1.145, 1.145]:
        box(oak, x, 0.41, 0.28, 0.097, 0.82, 0.47)
        for y in [0.1, 0.76]:
            box(gold, x, y, 0.515, 0.095, 0.039, 0.018)
    for y, h, w, mat in [
        (0.839, 0.101, 0.55, oak),
        (0.889, 0.027, 0.558, gold),
        (0.921, 0.064, 0.569, honey),
    ]:
        box(mat, 0, y, 0.26, 2.446, h, w)
    for i in range(6):
        vessel(-0.996 + i * 0.166, 0.953, 0.16, roll(0.17, 0.35))
    stack(0.83, 0.953, 0.29, 4)
    stack(0.52, 0.953, 0.415, 2)
    if side < 0:
        spindle(bronze, 0.195, 0.953, 0.351, [(0, 0.18), (0.048, 0.18), (0.071, 0.064), (0.206, 0.035)])
        for n, r in enumerate([0.25, 0.218, 0.18]):
            arc(
                [gold, bronze, gilt][n], 0.195, 1.353, 0.305 + n * 0.02, r, r, 0.022, 0.026, end=tau, n=22
            )
        rod(gold, (0.045, 1.046, 0.353), (0.36, 1.672, 0.353), 0.016)
        spindle(
            "Ceramic.53a4a1",
            0.195,
            1.351,
            0.356,
            [(-0.119, 0.039), (-0.074, 0.107), (0, 0.134), (0.074, 0.107), (0.119, 0.039)],
            12,
        )
        rod(gilt, (-0.05, 1.39, 0.389), (0.447, 1.289, 0.389), 0.013)
    else:
        for i in range(3):
            vessel(-0.29 + i * 0.213, 0.953, 0.346, roll(0.273, 0.42))
        for h in [1.43, 1.81]:
            box(oak, 0, h, 0.15, 1.07, 0.052, 0.27)
            for i in range(5):
                vessel(-0.38 + i * 0.19, h + 0.026, 0.172, roll(0.17, 0.286))
    for i in [-1, 1]:
        pendant(i * 0.955, 1.449, 0.313, 0.78, 2.78)


def planter(x, y, z):
    spindle(oak, x, y, z, [(0, 0.16), (0.18, 0.213), (0.35, 0.217), (0.433, 0.193)], 10)
    for h in [0.08, 0.359]:
        spindle(bronze, x, y, z, [(h, 0.221), (h + 0.045, 0.223)], 10)
    bouquet(x, y + 0.45, z, 0.171, 47)


def corbel(side, z):
    # Use a narrower knee above the side signs.
    inset = 0.52 if z < -3 else 0
    for mat, r, w, d in [
        (oak, 0.864, 0.174, 0.192),
        (honey, 0.852, 0.042, 0.219),
        (gold, 0.905, 0.013, 0.227),
    ]:
        arc(
            mat,
            side * (1.718 + inset),
            2.086,
            z - d / 2,
            r - inset,
            1.083 + r - 0.864,
            w,
            d,
            0 if side > 0 else pi / 2,
            pi / 2 if side > 0 else pi,
            n=12,
        )
    box(dark, side * 2.676, 1.62, z, 0.218, 3.25, 0.236)
    box(oak, side * 2.57, 1.5, z, 0.066, 2.98, 0.26)
    for y in [0.143, 2.086, 2.181, 3.152]:
        box(honey, side * 2.658, y, z, 0.334, 0.078, 0.321)
        box(bronze, side * 2.658, y + 0.056, z, 0.338, 0.034, 0.326)
    for y in [0.329, 1.893, 2.391]:
        spindle(gold, side * 2.658, y, z + 0.116, [(0, 0.059), (0.019, 0.053), (0.03, 0.027)], 8, W)


# Staggered, bevel-edged hearthstones and warm brass thresholds.
box(ebony, 0, -0.089, 0.5, 5.88, 0.095, 8.21)
for j in range(18):
    z = -3.28 + j * 0.46
    x = -2.9
    while x < 2.87:
        w = min(roll(0.45, 0.81), 2.9 - x)
        if 2.9 - x - w < 0.22:
            w = 2.9 - x
        mat = "Lime." + pick(["be8e71", "b18471", "946e61", "bb917f", "daae86", "b78f79", "ab7b69"])

        def corners(dx, dz, h):
            return [(x + w / 2 + a * dx, h, z + b * dz) for a, b in [(-1, 1), (1, 1), (1, -1), (-1, -1)]]

        top = corners(w * 0.5 - 0.011, 0.219, -0.005)
        lower = corners(w * 0.5, 0.23, -0.022)
        face(mat, top)
        for k in range(4):
            face(mat, [lower[k - 1], lower[k], top[k], top[k - 1]])
        x += w
for side in [-1, 1]:
    box(bronze, side * 0.992, -0.003, 0.48, 0.034, 0.006, 7.96)
    for i in range(24):
        box(gold, side * 0.992, 0, -3.26 + i * 0.324, 0.069, 0.004, 0.059)
# Subdivide the pile so the occlusion shading follows each side of the aisle.
for i in range(8):
    for j in range(16):
        uvs = [((i + a) / 8, (j + b) / 16) for a, b in [(0, 0), (1, 0), (1, 1), (0, 1)]]
        face("Silk.ffffff", [((u - 0.5) * 1.713, 0.001, 2.811 - v * 3.426) for u, v in uvs], uvs)
for j in range(70):
    box(paper, (j - 34.5) * 0.024, -0.001, -0.64, 0.014, 0.004, roll(0.052, 0.108))

# Flush niches along the rear wall stay behind the live arched gates.
for i in range(12):
    box("Lime.f0c899", (i - 5.5) * 0.488, 1.73, -3.535, 0.488, 3.46, 0.07)
box(dark, 0, 0.372, -3.461, 5.82, 0.745, 0.067)
for i in range(24):
    x = (i - 11.5) * 0.242
    box(oak, x, 0.363, -3.477 if abs(x) > 1.29 else -3.414, 0.224, 0.694, 0.042)
for y in [0.065, 0.691, 0.763, 2.427, 2.879, 3.291]:
    box(honey if y in [0.763, 2.427] else dark, 0, y, -3.404, 5.8, 0.077, 0.126)
box(oak, 0, 2.663, -3.382, 5.8, 0.363, 0.179)
for y in [2.487, 2.841]:
    box(gold, 0, y, -3.282, 5.8, 0.021, 0.03)
for side in [-1, 1]:
    library(side * 1.893, -3.401, 1.203)
    glazing(side * 0.807, 0.806, -3.399, 0.648, 1.48)
    for x in [1.243, 0.382, 2.549]:
        box(oak, side * x, 1.588, -3.404, 0.112, 1.643, 0.113)
    for x in [0.36, 1.075, 1.79, 2.503]:
        adapted("WindowHalfRoundFrame", (side * x, 3.099, -3.402), (0.682, 0.358, 0.093), oak)
        for j in range(8):
            a, b = pi * j / 8, pi * (j + 1) / 8
            face(
                "Amber.ffffff" if j % 2 else "Ice.ffffff",
                [
                    (side * x, 2.934, -3.44),
                    (side * x + 0.317 * cos(a), 2.934 + 0.317 * sin(a), -3.44),
                    (side * x + 0.317 * cos(b), 2.934 + 0.317 * sin(b), -3.44),
                ],
            )
    pendant(side * 2.54, 1.798, -2.95, 0.91, 3.21)
    planter(side * 2.626, -0.005, -2.489)

# Side returns have deep working counters, upper gallery rails and reading alcoves.
for side in [-1, 1]:
    place(side * 2.9, 0, -0.039, -side * pi / 2)
    box("Lime.edbd92", 0.574, 1.713, -0.043, 8.114, 3.45, 0.086)
    for h in [0.102, 0.776, 2.794, 3.192]:
        box(oak, 0.574, h, 0.067, 8.1, 0.119, 0.133)
    for x in [-2.44, 2.44]:
        if x * side < 0:
            library(x, 0.35, 1.418)
            for i in [-1, 1]:
                box(oak, x + i * 0.641, 1.206, 0.109, 0.107, 2.401, 0.227)
        else:
            glazing(x, 0.941, 0.08, 1.19, 1.615)
            box(oak, x, 0.863, 0.153, 1.517, 0.136, 0.395)
            for i in range(5):
                bouquet(x + 0.253 * (i - 2), 1.007, 0.25, 0.136, 21)
    for i in [-1, 1]:
        glazing(i * 0.796, 1.08, 0.06, 1.053, 1.58)
    adapted("WindowCircleFrame", (0, 2.357, 0.096), (0.68, 0.68, 0.134), honey)
    spindle("Ice.ffffff", 0, 2.357, 0.053, [(-0.024, 0.292), (0.003, 0.292)], 20, W)
    for i in range(4):
        a = i * pi / 4
        box(bronze, 0, 2.357, 0.129, 0.584, 0.023, 0.033, a)
    adapted("UpperRailing", (0, 3.028, 0.141), (3.016, 0.396, 0.225), oak)
    apothecary(side)
    for x in [-1.357, 1.357]:
        planter(x, -0.005, 0.239)
    for x in [-2.73, -1.235, 0.166, 1.05, 2.613]:
        bouquet(x, 2.88, 0.242, 0.181, 23)
        swag(x, 2.872, 0.241, roll(0.378, 0.763))

place()
for i in range(19):
    box(pick([oak, dark, oak]), (i - 9) * 0.312, 3.475, 0.526, 0.31, 0.081, 8.217)
for x in [-2.051, -0.81, 0.81, 2.051]:
    box(dark, x, 3.388, 0.526, 0.119, 0.139, 8.207)
    box(honey, x, 3.314, 0.526, 0.037, 0.017, 8.207)
for z in [-3.154, -1.571, 0.32, 2.135, 3.96]:
    box(dark, 0, 3.271, z, 5.82, 0.23, 0.198)
    for y in [3.169, 3.359]:
        box(honey, 0, y, z, 5.819, 0.045, 0.216)
    for side in [-1, 1]:
        corbel(side, z)
        for x in [0.516, 1.48, 2.289]:
            box(bronze, side * x, 3.263, z, 0.095, 0.23, 0.222)
            spindle(gilt, side * x, 3.274, z + 0.113, [(0, 0.038), (0.014, 0.026)], 6, W)
        if z < 1:
            rod("Herbs.5c6624", (side * 0.872, 3.134, z + 0.13), (side * 2.614, 3.134, z + 0.13), 0.027)
            for i in range(7):
                bouquet(side * (2.551 - i * 0.267), 3.117 + roll(-0.06, 0.035), z + 0.132, 0.152, 18)
            # Keep the trailing flowers clear of the generated signs.
            fall = 0.22 if z < -3 else 1
            swag(side * 2.216, 3.112, z + 0.12, fall * roll(0.423, 0.682))
            swag(side * 1.222, 3.121, z + 0.135, fall * 0.254)
        if -0.1 < z < 1:
            for x, y, s in [(1.837, 2.539, 1.064), (2.128, 2.769, 0.658), (1.538, 2.837, 0.589)]:
                pendant(side * x, y, z, s, 3.228)
        if -2 < z < -1:
            pendant(side * 2.18, 2.202, z, 0.899, 3.207)

print("Faces", {k: len(v) for k, v in batches.items()}, flush=True)
# Bake short-range contact shadows and lamp bounce into the vertex tints.
# Meshes stay static in the game, independent of the camera and movable props.
points, polys = [], []
for batch in batches.values():
    for _, vs, _ in batch:
        polys.append(tuple(range(len(points), len(points) + len(vs))))
        points.extend(vs)
tree = BVHTree.FromPolygons(points, polys)
directions = [
    Vector((cos(k * 2.4), sin(k * 2.4), 0.3 + ((k * 7) % 11) * 0.175)).normalized() for k in range(12)
]


@lru_cache(None)
def rgb(hexcode):
    return tuple((v / 255) ** 2.2 for v in bytes.fromhex(hexcode))


def shade(p, normal):
    rotation = W.rotation_difference(normal)
    p = p + normal * 0.004
    occlusion = 0
    for ray in directions:
        dist = tree.ray_cast(p, rotation @ ray, 0.38)[3]
        if dist is not None:
            occlusion += 1 - dist / 0.38
    ao = max(0.195, 1 - 0.075 * occlusion)
    warm = 0
    for center, scale in lamps:
        d = center - p
        if d.length_squared < 1.2:
            warm += (
                scale**2 * max(0, d.normalized().dot(normal)) * (1 / (0.103 + d.length_squared) - 0.76)
            )
    return (ao * (1 + 0.244 * warm), ao * (0.97 + 0.098 * warm), ao * (0.938 + 0.021 * warm))


emission = {
    "Ice": (0.25, 0.666, 0.816),
    "Jade": (0.156, 0.546, 0.412),
    "Azure": (0.098, 0.445, 0.809),
    "Amber": (0.987, 0.584, 0.136),
    "Flame": (1, 0.63, 0.123),
}
materials = {}
for key, batch in batches.items():
    mesh = bpy.data.meshes.new(key)
    obj = bpy.data.objects.new(key, mesh)
    scene.collection.objects.link(obj)
    verts, faces, colors, tex = [], [], [], []
    # Share vertices on the small lathed props, petal clusters and lamp cages.
    # A single tint at each join keeps the file compact without a decoder.
    shared = {}
    for color, vs, uv in batch:
        faces.append(tuple(range(len(verts), len(verts) + len(vs))))
        verts.extend((p.x, -p.z, p.y) for p in vs)
        if uv:
            tex.extend(uv)
        center = sum(vs, Vector()) / len(vs)
        normal = (vs[1] - vs[0]).cross(vs[2] - vs[0]).normalized()
        if key in emission or normal.length < 0.99:
            colors.extend([(1, 1, 1, 1)] * len(vs))
        else:
            base = rgb(color)
            large = max((p - center).length_squared for p in vs) > 0.057
            shade_center = shade(center, normal)
            for p in vs:
                light = shade(p.lerp(center, 0.083), normal) if large else shade_center
                colors.append((*[min(1, c * s) for c, s in zip(base, light)], 1))
    if not tex:
        for i, v in enumerate(verts):
            shared.setdefault(v, len(shared))
        indices = np.array([shared[v] for v in verts])
        rgba = np.zeros((len(shared), 4))
        np.add.at(rgba, indices, colors)
        colors = rgba / np.bincount(indices)[:, None]
        faces = [tuple(indices[list(f)]) for f in faces]
        verts = list(shared)
    mesh.from_pydata(verts, [], faces)
    if tex:
        mesh.uv_layers.new().data.foreach_set("uv", np.float32(tex).ravel())
    attr = mesh.color_attributes.new(name="Glaze", type="BYTE_COLOR", domain="POINT")
    attr.data.foreach_set("color", np.float32(colors).ravel())
    mesh.color_attributes.active_color = attr
    mat = bpy.data.materials.new(key)
    mat.use_backface_culling = key != "Herbs"
    materials[key] = mat
    bsdf = mat.node_tree.nodes.get("Principled BSDF")
    bsdf.inputs["Base Color"].default_value = (1, 1, 1, 1)
    bsdf.inputs["Roughness"].default_value = 0.345 if key in ["Gold", "Ceramic"] else 0.78
    if key in ["Gold", "Iron"]:
        bsdf.inputs["Metallic"].default_value = 0.35
    if key in emission:
        bsdf.inputs["Base Color"].default_value = (0.12, 0.12, 0.12, 1)
        bsdf.inputs["Emission Color"].default_value = (*emission[key], 1)
        bsdf.inputs["Emission Strength"].default_value = 1
    if key in textures:
        node = mat.node_tree.nodes.new("ShaderNodeTexImage")
        node.image = textures[key]
        node.location = (-720, 200)
        mat.node_tree.links.new(node.outputs[0], bsdf.inputs["Base Color"])
    mesh.materials.append(mat)
    print(key, len(mesh.loop_triangles), "triangles", flush=True)

triangles = sum(len(o.data.loop_triangles) for o in scene.objects)
print("Total triangles", triangles, flush=True)
bpy.ops.export_scene.gltf(
    filepath=str(output / "workshop.glb"),
    export_format="GLB",
    export_vertex_color="ACTIVE",
    export_normals=False,
    export_yup=True,
    export_cameras=False,
    export_lights=False,
    export_image_format="AUTO",
    export_draco_mesh_compression_enable=False,
)
print(
    "Exported", (output / "workshop.glb").stat().st_size, "bytes in", time.monotonic() - start, flush=True
)

# Authoring scene uses the same tints that GLTFLoader multiplies into baseColor.
for key, mat in materials.items():
    if key in emission:
        continue
    nodes = mat.node_tree.nodes
    c = nodes.new("ShaderNodeVertexColor")
    c.layer_name = "Glaze"
    c.location = (-670, -80)
    color = c.outputs[0]
    if key in textures:
        mix = nodes.new("ShaderNodeMixRGB")
        mix.blend_type = "MULTIPLY"
        mix.inputs[0].default_value = 1
        mix.location = (-352, 130)
        mat.node_tree.links.new(nodes.get("Image Texture").outputs[0], mix.inputs[1])
        mat.node_tree.links.new(color, mix.inputs[2])
        color = mix.outputs[0]
    mat.node_tree.links.new(color, nodes.get("Principled BSDF").inputs["Base Color"])


def light(name, position, power, color, size):
    lamp = bpy.data.lights.new(name, "POINT")
    lamp.energy, lamp.color, lamp.shadow_soft_size = power, color, size
    obj = bpy.data.objects.new(name, lamp)
    scene.collection.objects.link(obj)
    x, y, z = position
    obj.location = x, -z, y


light("Front", (0, 2.5, 1.2), 570, (1, 0.78, 0.538), 0.58)
light("Rear", (0, 2.42, -2.16), 352, (1, 0.805, 0.57), 0.49)
light("Fill", (-0.54, 1.83, 0.135), 245, (0.65, 0.812, 1), 1.4)
camera = bpy.data.cameras.new("Player 54 degrees")
scene.camera = bpy.data.objects.new("Player", camera)
scene.collection.objects.link(scene.camera)
scene.camera.location = (0, -4.55, 1.76)
scene.camera.rotation_euler = (
    (Vector((0, 1.5, 1.05)) - scene.camera.location).to_track_quat("-Z", "Y").to_euler()
)
camera.sensor_fit = "VERTICAL"
camera.angle = radians(54)
scene.render.resolution_x, scene.render.resolution_y, scene.render.resolution_percentage = 1360, 850, 100
scene.render.engine = "CYCLES"
scene.cycles.samples = 6
scene.cycles.max_bounces = 2
scene.cycles.use_denoising = True
scene.view_settings.view_transform = "Standard"
scene.render.filepath = str(output / "workshop.png")
scene.render.image_settings.file_format = "PNG"
bpy.ops.outliner.orphans_purge(do_recursive=True)
bpy.ops.file.pack_all()
bpy.context.preferences.filepaths.save_version = 0
bpy.ops.wm.save_as_mainfile(filepath=str(output / "workshop.blend"), compress=True)
bpy.ops.render.render(write_still=True)
print("Total time", time.monotonic() - start)
