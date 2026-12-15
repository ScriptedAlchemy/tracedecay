"""Build the spring valley. Run Blender in background with --python garden.py -- OUTPUT_DIR [HOUSE_GLB].

Geometry is authored in the game's Y-up frame. The village camera sees about
0.123 units of rise per unit of distance, so the cascade and distant summits
are placed by their projected height. All paint is stored on mesh vertices.
"""

import math
from math import cos, pi, sin, tau
from pathlib import Path
import random
import sys

import bmesh
import bpy
import numpy as np
from mathutils import Vector as V
from mathutils.bvhtree import BVHTree

out = Path(sys.argv[sys.argv.index("--") + 1]).resolve()
out.mkdir(parents=True, exist_ok=True)
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.context.preferences.filepaths.save_version = 0
scene = bpy.context.scene
rng = random.Random(35981)
u = rng.uniform
pick = rng.choice
up = V((0, 1, 0))
front = V((0, 0, 1))
right = V((1, 0, 0))
pitch = 1.48 / 12


def paint(hex_color):
    if isinstance(hex_color, str):
        return V(tuple((c / 255) ** 2.2 for c in bytes.fromhex(hex_color)))
    return hex_color


def mix(a, b, t):
    return paint(a).lerp(paint(b), max(0, min(1, t)))


class Layer:
    def __init__(self, name, emission=0):
        self.name = name
        self.emission = emission
        self.points = []
        self.colors = []
        self.faces = []
        layers.append(self)

    def add(self, p, c):
        self.points.append(V(p))
        self.colors.append(paint(c))
        return len(self.points) - 1

    def face(self, *indices):
        self.faces.append(indices)

    def join(self, a, b, loop=True):
        for i in range(0 if loop else 1, len(a)):
            self.face(a[i - 1], a[i], b[i], b[i - 1])


layers = []
alps = Layer("High country")
clouds = Layer("Sunlit clouds")
hills = Layer("Timberline")
stone = Layer("Granite and limestone")
water = Layer("Snowmelt")
wood = Layer("Orchard")
greens = Layer("Garden")
silk = Layer("Petals")
brass = Layer("Lanterns")
glow = Layer("Candlelight", 2.8)


def tube(m, points, radii, color, n=6, phase=0):
    """Sweep tapered rings along a branch, stalk or carved molding."""
    path = list(map(V, points))
    axis = front
    prev = None
    for i, (p, r) in enumerate(zip(path, radii)):
        d = (path[min(i + 1, len(path) - 1)] - path[max(0, i - 1)]).normalized()
        if abs(d.dot(axis)) > 0.98:
            axis = up
        side = d.cross(axis).normalized()
        axis = side.cross(d)
        c = color[i] if isinstance(color, list) else color
        ring = [
            m.add(p + (axis * cos(a) + side * sin(a)) * r, c) for a in (phase + j * tau / n for j in range(n))
        ]
        if prev:
            m.join(prev, ring)
        else:
            m.face(*reversed(ring))
        prev = ring
    m.face(*prev)


def clump(m, p, size, c, n=7, steps=3, variance=0.13):
    """Irregular ellipsoids, with shaded skirts and lighter upper faces."""
    x, y, z = p
    w, h, d = size
    phase = u(0, tau)
    bottom = m.add((x, y - h, z), paint(c) * 0.44)
    top = m.add((x, y + h, z), paint(c) * 1.15)
    prev = None
    for k in range(1, steps):
        t = k * pi / steps
        row = []
        for j in range(n):
            a = phase + tau * (j + 0.28 * k) / n
            r = sin(t) * u(1 - variance, 1 + variance)
            v = -cos(t) + u(-variance, variance)
            row.append(
                m.add(
                    (x + w * r * sin(a), y + h * v, z + d * r * cos(a)),
                    paint(c) * (0.82 + 0.34 * v) * u(0.88, 1.1),
                )
            )
        if k == 1:
            for j in range(n):
                m.face(bottom, row[j], row[j - 1])
        else:
            m.join(prev, row)
        prev = row
    for j in range(n):
        m.face(top, prev[j - 1], prev[j])


def slab(m, x, y, z, w, h, d, c, bevel=0.03, jitter=0.05):
    # y marks the upper surface. Chamfered corners follow the same
    # irregular footprint through the stone's three horizontal courses.
    b = min(bevel, w * 0.22, d * 0.22, h * 0.43)
    corners = [
        (a + u(-jitter, jitter) * w, f + u(-jitter, jitter) * d)
        for a, f in (
            (w / 2 - b, d / 2),
            (w / 2, d / 2 - b),
            (w / 2, -d / 2 + b),
            (w / 2 - b, -d / 2),
            (-w / 2 + b, -d / 2),
            (-w / 2, -d / 2 + b),
            (-w / 2, d / 2 - b),
            (-w / 2 + b, d / 2),
        )
    ]
    prev = None
    for k, (height, inset, shade) in enumerate(((-h, 0, 0.37), (-b, 0, 0.84), (0, b, 1.14))):
        row = [
            m.add(
                (x + a * (1 - 2 * inset / w), y + height, z + f * (1 - 2 * inset / d)),
                paint(c) * shade * u(0.89, 1.08),
            )
            for a, f in corners
        ]
        if k:
            m.join(prev, row)
        else:
            m.face(*reversed(row))
        prev = row
    m.face(*row)


# Glaciated cirques. Alternating overhangs and spurs break up the snow line.
for k, (x, skyline, width) in enumerate(
    [
        (-8, 5.6, 3),
        (-4.1, 4.95, 2.6),
        (-0.4, 4.85, 2.7),
        (3.4, 5.16, 2.8),
        (6.5, 5.8, 3.2),
        (9.2, 4.86, 2.9),
        (-5.4, 5.28, 2.6),
        (-2.02, 5.38, 2.2),
        (-0.83, 4.93, 2),
        (1.28, 5.16, 2),
        (2.32, 5.55, 2.4),
        (5.35, 4.82, 2.2),
    ]
):
    z = -18 if k < 6 else -14
    peak = skyline + pitch * z
    drift = u(-1.2, 1.2)
    count = 24
    spurs = [u(0.6, 1.3) for _ in range(count)]
    snow = [u(0.095, 0.33) for _ in range(count)]
    prev = None
    for i in range(9):
        t = 1 - i / 8
        row = []
        for j in range(count):
            a = tau * j / count
            r = width * (0.042 + t**0.88) * spurs[j] * u(0.88, 1.13)
            shade = 0.55 + 0.32 * sin(a) + 0.18 * (spurs[j] - 0.7)
            ice = mix("92c6f6", "fff9ea", shade)
            rock = mix("244c99", "6694d0", shade)
            c = mix(rock, ice, 0.5 + (snow[j] - t) * 12)
            c = mix(c, "83bade", (0.45 if k < 6 else 0.055) + t * 0.45)
            row.append(
                alps.add(
                    (x + drift * t + sin(a) * r, peak - t * 3.86 + u(-0.122, 0.122), z + cos(a) * r * 0.55),
                    c * u(0.81, 1.15),
                )
            )
        if i:
            alps.join(prev, row)
        prev = row
    alps.face(*row)

for x, h, size in [
    (-7, 6.3, 1.1),
    (-3.3, 5.21, 0.75),
    (-0.83, 5.29, 0.71),
    (-1.2, 5.83, 0.68),
    (0.2, 5.23, 0.38),
    (1.73, 5.52, 0.84),
    (3.51, 5.13, 0.6),
    (5.5, 5.73, 0.9),
    (8.1, 6, 1.1),
]:
    for i in range(8):
        a = u(-1, 1)
        r = size * (1.24 - abs(a)) * u(0.15, 0.38)
        clump(
            clouds,
            (x + a * size, h - 1.5 + r * 0.44, -12.3 + u(-0.32, 0.32)),
            (r * 1.7, r * 0.79, r),
            pick(["fffafa", "eef8ff", "fffbec"]),
            7,
            4,
        )


def fir(x, y, z, h, near):
    c = pick(["175968", "1c6a59", "488666", "286f75"] if near else ["397697", "377d8c", "519289", "376389"])
    w = h * u(0.16, 0.28)
    for t in range(3 if near else 2):
        r = w * (1 - 0.20 * t)
        bottom = y + t * h * 0.21
        tip = hills.add((x, bottom + h * (0.58 if near else 0.79), z), mix(c, "c5e680", 0.26))
        ring = []
        for j in range(6):
            a = tau * j / 6 + t * 0.45
            ring.append(
                hills.add(
                    (x + sin(a) * r, bottom + u(-0.08, 0.08) * h, z + cos(a) * r), paint(c) * u(0.48, 1.08)
                )
            )
        for j in range(6):
            hills.face(tip, ring[j - 1], ring[j])


for layer, z in enumerate((-11.8, -8.8, -6.3)):

    def ridge(x):
        return (
            4.17
            - 0.68 * layer
            + 0.32 * sin(2 * x + layer)
            + 0.31 * cos(1.2 * x - layer)
            + 0.14 * cos(4 * x + layer)
            + z * pitch
        )

    for i in range(8):
        row = []
        for j in range(121):
            x = (j - 60) / 6
            y = ridge(x) - i * 0.41 + u(-0.09, 0.09)
            c = mix(
                ["437ba2", "26748b", "265268"][layer],
                ["80b9bb", "7eb28b", "a4c756"][layer],
                1 - i * 0.34 + u(-0.25, 0.25),
            )
            row.append(hills.add((x, y, z + i * 0.286 + u(-0.12, 0.12)), c * u(0.68, 1.15)))
        if i:
            hills.join(row, prev, False)
        prev = row
    for i in range(172):
        x = pick([-1, 1]) * u(0.75 if layer == 0 else 2.6, 7.8)
        t = u(0, 1.3)
        fir(x, ridge(x) - 0.16 - t, z + t * 0.91, u(0.19, 0.59), layer > 0)

# Two curtains of meltwater break over mossy ledges into the creek.
for side, x, height, z in [(-1, -3.83, 2.77, -5.1), (1, 3.72, 3.42, -5.62)]:
    for i in range(17):
        dx = u(-1.7, 1.7)
        r = u(0.21, 0.47)
        y = height - abs(dx) * 0.45 + u(-0.32, 0.08)
        clump(
            hills,
            (x + dx, y * 0.22 - 0.14, z - 0.22),
            (r, y * 0.78 + 0.16, r),
            pick(["3d657a", "557784", "305273", "678589"]),
            8,
            5,
        )
        clump(hills, (x + dx, y - 0.07, z - 0.18), (r * 1.14, r * 0.48, r), "84ac47")
        fir(x + dx, y, z - 0.3, u(0.24, 0.66), True)
    for b in range(2):
        start = height if b == 0 else height * 0.48
        end = height * 0.48 - 0.14 if b == 0 else -0.31
        xx = x + b * 0.055 * side
        zz = z + b * 0.89
        width = (0.23 if side < 0 else 0.25) + b * 0.053
        for j in range(14):
            t = (j - 7) / 7
            color = pick(["2ebeff", "6fdfff", "b9feff", "1788ea", "85f6ff"])
            for k, (fall, depth) in enumerate(
                [(0, -0.19), (0, 0.25), (0.09, 0.46), (0.25, 0.53), (0.55, 0.61), (0.79, 0.65), (1, 0.77)]
            ):
                y = start + (end - start) * fall
                row = [
                    water.add(
                        (
                            xx
                            + (t + dt) * width * (1 + fall * 0.18)
                            + 0.021 * sin(k * 0.88)
                            + 0.056 * side * fall * fall,
                            y,
                            zz + depth + 0.019 * sin(j),
                        ),
                        mix(color, "faffff", 0.63 if k in (1, 6) else 0.06),
                    )
                    for dt in (0, 0.17)
                ]
                if k:
                    water.join(row, prev, False)
                prev = row
        for i in range(18):
            r = u(0.031, 0.083)
            clump(
                water,
                (xx + u(-width, width), end + 0.11 + u(-0.05, 0.12), zz + u(0.66, 0.95)),
                (r * 1.65, r, r),
                "ccf9ff",
                5,
                2,
            )
        for sign in (-1, 1):
            for i in range(4):
                r = u(0.21, 0.45)
                px = xx + sign * (width + r * 0.77 + u(0, 0.58))
                y = end + u(0.04, 0.38)
                clump(stone, (px, y - 1.1, zz + 0.5), (r, 1.24, r), "536279")
                clump(greens, (px, y + 0.06, zz + 0.5), (r, 0.18, r), "82ad29")

# Alpine hamlets have windows only. Their scale and cool shadows recede into the hills.
for x, y, z, s in [
    (-3.54, 2.84, -6.85, 0.31),
    (-4.21, 2.7, -6.76, 0.22),
    (4.12, 3.3, -6.42, 0.38),
    (4.56, 3.2, -6.46, 0.22),
    (5.33, 2.69, -6.41, 0.37),
    (-5.6, 2.71, -6.72, 0.4),
    (1.55, 3.16, -9.4, 0.21),
]:
    clump(hills, (x, y - 1.31, z), (0.69, 1.33, 0.46), "79a458")
    slab(hills, x, y + 0.62 * s, z, s, s * 0.82, s * 0.68, "ffe5b1", 0.012, 0)
    for sign in (-1, 1):
        roof = [
            hills.add((x + dx * s, y + dy * s, z + dz * s), "ce5232" if sign > 0 else "9b4134")
            for dx, dy, dz in (
                (0, 1.23, -0.47),
                (0, 1.23, 0.47),
                (0.65 * sign, 0.54, 0.47),
                (0.65 * sign, 0.54, -0.47),
            )
        ]
        hills.face(*(roof if sign > 0 else roof[::-1]))
        slab(
            glow,
            x + sign * s * 0.25,
            y + s * 0.46,
            z + s * 0.382,
            s * 0.18,
            s * 0.27,
            0.016,
            "ffae28",
            0.002,
            0,
        )
    hills.face(
        *[
            hills.add((x + dx * s, y + dy * s, z + s * 0.38), "fff3ca")
            for dx, dy in ((-0.58, 0.57), (0.58, 0.57), (0, 1.2))
        ]
    )
    slab(hills, x + s * 0.29, y + s * 1.24, z, s * 0.13, s * 0.48, s * 0.16, "8c6559", 0.005, 0)


# Deep turquoise pools and broken horizontal highlights. Keep the water
# continuous under the banks so a wider camera can see the river bend.
def surface(x, z):
    return -0.35 + 0.018 * sin(8 * x + 7 * z) + 0.016 * sin(3 * x - 5 * z)


for j in range(31):
    z = 11.6 - j * 0.585
    row = []
    for i in range(39):
        x = (i - 19) * 0.53
        y = surface(x, z)
        c = mix("103d82", "00b7d3", 0.45 + 0.25 * sin(2 * x + z) + 0.2 * cos(3 * z - 2 * x) + u(-0.17, 0.17))
        row.append(water.add((x, y, z), c))
    if j:
        water.join(prev, row, False)
    prev = row

for i in range(415):
    z = u(-4.2, 10)
    x = pick([-1, 1]) * u(2.4 if z > 2 else 3.19, 6.4)
    w = u(0.026, 0.2)
    y = -0.315 + u(0, 0.018)
    c = pick(["d3ffff", "339eea", "7ffcff", "d4fff8", "ffefbd"])
    water.face(
        *[water.add((x + dx * w, y, z + dz * w), c) for dx, dz in ((-1, 0), (0, 0.44), (1, 0), (0.22, -0.33))]
    )

granite = ["837483", "766475", "a08e85", "b19d90", "695b69", "8e8384", "b49588"]
limestone = ["d8bba1", "bca496", "f2d6ae", "c8aea1", "c2977d", "d6b394"]
moss = ["4c971a", "98ba22", "698e15", "3c841b", "8eb526", "4e9227"]
bark = ["542a35", "60332d", "794033", "854432"]


# An arched packhorse bridge, with individual voussoirs and parapet.
def bridge(cx, z, scale):
    def pt(x, y, d):
        return cx + x * scale, (y + 0.33) * scale - 0.33, z + d * scale

    for j in range(13):
        row = []
        for t in (j / 13 + 0.001, (j + 1) / 13 - 0.001):
            a = pi * t
            for r, d in ((0.55, 0.26), (0.74, 0.26), (0.74, -0.26), (0.55, -0.26)):
                c = pick(limestone) if r > 0.6 else "986f67"
                row.append(stone.add(pt(cos(a) * r, -0.27 + sin(a) * r, d), c))
        stone.join(row[:4], row[4:])
        stone.face(*reversed(row[:4]))
        stone.face(*row[4:])
    for j in range(-6, 7):
        x = j * 0.176
        y = 0.57 - 0.28 * x * x
        base = math.sqrt(max(0, 0.74**2 - x * x)) - 0.31
        slab(
            stone,
            *pt(x, y - 0.04, 0),
            0.179 * scale,
            (y - base) * scale,
            0.46 * scale,
            pick(granite),
            0.012,
            0.012,
        )
        slab(stone, *pt(x, y, 0), 0.176 * scale, 0.091 * scale, 0.58 * scale, pick(limestone), 0.012, 0.01)
        for d in [0.225]:
            slab(
                stone,
                *pt(x, y + 0.126, d),
                0.174 * scale,
                0.15 * scale,
                0.09 * scale,
                pick(granite),
                0.008,
                0.012,
            )
            slab(
                stone, *pt(x, y + 0.16, d), 0.18 * scale, 0.043 * scale, 0.136 * scale, "ffd69b", 0.009, 0.01
            )
    for sign in (-1, 1):
        for j in range(7):
            r = u(0.11, 0.32) * scale
            clump(stone, pt(sign * u(0.77, 1.1), u(-0.28, 0.04), 0.29), (r, r, r), pick(granite), 6)
            clump(greens, pt(sign * u(0.81, 1.1), 0.11, 0.25), (r, r * 0.75, r), pick(moss), 6)


bridge(-3.97, -0.93, 0.89)
# The central island narrows into the approach. A low plinth runs under
# the entire building and the flat landing at the threshold.
slab(stone, 0, -0.058, -0.75, 6.55, 0.75, 4.32, "665865", 0.055, 0.002)
slab(stone, 0, -0.069, 1.53, 5.87, 0.68, 0.93, "655454", 0.05, 0.003)
for k in range(2):
    for i in range(14):
        x = (i - 6.5) * 0.453
        slab(stone, x, -0.012, 0.64 + k * 0.47, 0.447, 0.18, 0.46, pick(limestone), 0.026, 0.012)

# Paved landings between the descending courses.
for k in range(16):
    z = 1.55 + 0.58 * k
    y = -0.012 - min(4, k // 2) * 0.064
    half = 1.1 + k * 0.029
    slab(stone, 0, y - 0.057, z, 2 * half + 0.055, 0.47, 0.62, "645363", 0.018, 0.005)
    n = 5 if k % 2 else 4
    xs = [-half] + [(2 * j / n - 1) * half + u(-0.118, 0.118) for j in range(1, n)] + [half]
    for a, b in zip(xs, xs[1:]):
        slab(stone, (a + b) * 0.5, y, z, b - a - 0.009, 0.19, 0.573, pick(limestone), 0.041, 0.011)

# A cut face of dark stone, with mossy hummocks on each side of the stream.
banks = []
for sign in (-1, 1):
    for i in range(44):
        z = u(0.95, 9.35)
        inner = 1.12 + 0.05 * z
        outer = 3.31 - 0.16 * z + 0.32 * sin(z * 2)
        x = sign * u(inner, outer)
        r = u(0.19, 0.51)
        y = -0.14 - 0.018 * z + u(-0.096, 0.1)
        clump(stone, (x, y - 0.14, z), (r, r * 0.78, r), pick(granite), 6)
        if i % 4:
            h = y + 0.32 * r
            clump(greens, (x, h, z), (r * 0.93, r * 0.62, r), pick(moss), 6)
            banks.append((x, h + r * 0.4, z, r))
    for i in range(34):
        z = u(-3.2, 9.24)
        x = sign * (4.76 + 0.24 * cos(z * 1.37) - max(0, z - 3) * 0.19 + u(-0.16, 0.43))
        y = 0.08 + u(-0.18, 0.12)
        r = u(0.26, 0.55)
        clump(stone, (x, y - 0.33, z), (r, 0.4, r), pick(granite), 7)
        clump(greens, (x, y, z), (r, 0.27, r), pick(moss), 6)
        banks.append((x, y + 0.14, z, r))
    # Retaining wall and visible shoreline around the foundation.
    for i in range(12):
        x = sign * (2.5 + u(0.26, 0.75))
        z = -0.2 + i * 0.255
        r = u(0.13, 0.32)
        clump(stone, (x, -0.123, z), (r, 0.29, r), pick(granite), 7)
        clump(greens, (x, 0.055, z), (r, r * 0.63, r), pick(moss), 7)
        banks.append((x, 0.08 + r * 0.42, z, r))


def lantern(x, y, z, s):
    def candle(m, ys, rs, c, n=8):
        tube(m, [(x, y + h * s, z) for h in ys], [r * s for r in rs], c, n, pi / n)

    candle(stone, [0, 0.16, 0.19, 0.4, 0.43], [0.21, 0.21, 0.173, 0.15, 0.18], "b1957c")
    candle(brass, [0.43, 0.46, 0.54, 0.57, 0.63], [0.18, 0.17, 0.084, 0.159, 0.15], "693645")
    candle(brass, [0.59, 0.615], [0.165, 0.165], "ffc445")
    candle(glow, [0.62, 0.9], [0.126, 0.169], "ffb934", 6)
    for j in range(6):
        a = tau * j / 6 + pi / 6
        tube(
            brass,
            [(x + r * s * sin(a), y + h * s, z + r * s * cos(a)) for r, h in ((0.132, 0.61), (0.176, 0.91))],
            [0.014 * s, 0.018 * s],
            "783d27",
            4,
        )
    candle(
        brass,
        [0.9, 0.94, 0.968, 1.08, 1.13],
        [0.18, 0.213, 0.167, 0.079, 0.04],
        ["f4a337", "a35931", "4b3348", "754049", "f2a52d"],
    )
    clump(brass, (x, y + s * 1.15, z), (0.047 * s, 0.065 * s, 0.047 * s), "ffb629", 6)


for side in (-1, 1):
    lantern(side * 1.42, -0.22, 2.79, 0.69)
    lantern(side * 1.83, -0.33, 7.74, 0.89)
    lantern(-3.97 + side * 0.436, 0.42, -0.68, 0.298)


def leaf(m, p, d, w, c):
    normal = V(d).cross(front).normalized()
    mid = p + d * 0.49
    a = m.add(p, paint(c) * 0.48)
    b = m.add(mid + normal * w, c)
    t = m.add(p + d, mix(c, "ffed80", 0.22))
    e = m.add(mid - normal * w, paint(c) * 0.79)
    f = m.add(mid + front * w * 0.65, paint(c) * 1.13)
    m.face(a, f, e)
    m.face(e, f, t)
    m.face(t, f, b)
    m.face(b, f, a)


petals = ["ff2375", "ff60ac", "fa419b", "ffe6ef", "ff86c4", "e51163"]
garden_colors = [
    petals,
    ["9068ff", "c354ff", "b28aff", "ded6ff"],
    ["ffd218", "fff1c4", "ff8a16"],
    ["fff2da", "fffcfd", "ffb8e3"],
]


def flower(p, r, c):
    # Five scalloped lobes curl around a raised saffron center.
    n = V((u(-0.58, 0.58), u(-0.38, 0.92), 1)).normalized()
    tangent = up.cross(n).normalized()
    bitangent = n.cross(tangent)
    angle = u(0, tau)
    center = silk.add(p + n * r * 0.31, paint(c) * 0.54)
    ring = []
    for j in range(15):
        a = angle + tau * j / 15
        base = j % 3 == 0
        radial = tangent * cos(a) + bitangent * sin(a)
        q = p + radial * r * (0.54 if base else u(0.85, 1.05)) + n * r * (0 if base else 0.2)
        ring.append(silk.add(q, paint(c) * 0.83 if base else mix(c, "ffedfc", u(0.025, 0.13))))
    for j in range(15):
        silk.face(center, ring[j - 1], ring[j])
    if r > 0.055:
        heart = p + n * r * 0.42
        silk.face(
            *[
                silk.add(heart + (tangent * cos(a) + bitangent * sin(a)) * r * 0.23, "ffd32a")
                for a in (0, pi / 2, pi, 3 * pi / 2)
            ]
        )


for x, y, z, r in banks:
    p = V((x, y, z))
    for j in range(7):
        a = u(-pi, pi)
        d = V((cos(a) * r, u(0.16, 0.74) * r, sin(a) * r))
        leaf(greens, p, d, r * u(0.09, 0.165), pick(moss))
    palette = pick(garden_colors)
    for j in range(4):
        a = u(-pi, pi)
        q = p + V((cos(a) * r * 0.61, u(0.22, 0.57) * r, sin(a) * r * 0.63))
        flower(q, u(0.045, 0.099), pick(palette))


# Old cherry trunks stand on the outer banks. Forked branches spread over
# the upper corners and weeping racemes hang down between them.
for sign in (-1, 1):
    z = 1.13 if sign < 0 else 0.27
    x = sign * 4.86
    tube(
        wood,
        [
            (x, 0.02, z),
            (x, 0.6, z),
            (x - sign * 0.22, 2.4, z),
            (x, 3.45, z),
            (x - sign * 0.26, 4.6, z),
            (x - sign * 0.89, 5.3, z),
            (x - sign * 1.65, 5.74, z),
        ],
        [0.47, 0.33, 0.21, 0.25, 0.18, 0.11, 0.048],
        pick(bark),
        9,
    )
    for j in range(7):
        t = 0.12 + j * 0.4
        anchor = [
            (0.02, 3.54),
            (0.11, 3.94),
            (0.21, 4.39),
            (0.38, 4.73),
            (0.61, 4.99),
            (0.89, 5.3),
            (1.31, 5.54),
        ][j]
        start = V((x - sign * anchor[0], anchor[1], z))
        end = V((x - sign * t, 4.32 + 0.49 * t + u(-0.17, 0.25), z + u(-0.14, 0.65)))
        knee = start.lerp(end, 0.55) + V((-0.25 * sign, 0.11, 0.02))
        tube(wood, [start, knee, end], [0.116 - 0.009 * j, 0.062, 0.018], pick(bark), 6)
        for k in range(5):
            a = u(0.4, 1.16)
            p = knee.lerp(end, a) + V((u(-0.19, 0.19), u(-0.17, 0.17), u(0, 0.15)))
            r = u(0.15, 0.32)
            clump(greens, p, (r * 1.25, r, r), pick(["324915", "677617", "6e401c", "42571b"]), 6)
            for i in range(8):
                d = V((u(-1, 1), u(-0.89, 0.8), u(0.3, 1.5))) * r
                leaf(greens, p, d, r * u(0.15, 0.34), pick(moss + ["d6b526", "fca326"]))
            for i in range(9):
                d = V((u(-1, 1), u(-0.96, 1), u(0.71, 1.27))).normalized() * r * 1.1
                flower(p + d, u(0.041, 0.102), pick(petals))
            if k == 3 or (k == 1 and j % 2):
                q = p + front * 0.1
                length = u(0.31, 0.72)
                tip = q + V((0.04, -length, 0.06))
                tube(wood, [q, tip], [0.014, 0.005], "654519", 4)
                for i in range(16):
                    f = i / 16
                    d = V((u(-0.11, 0.11), 0, u(0.01, 0.1))) * (1 - 0.8 * f)
                    flower(q.lerp(tip, f) + d, 0.069 - 0.04 * f, pick(petals + ["ab57fb", "bb60fe"]))


# Crowns of flowering currant spilling over the limestone walls. The upper
# cherries and banks have larger flowers than the plants at the falls.
def spray(p, r, palette, count):
    clump(greens, p, (r * 1.1, r * 0.83, r), pick(moss), 7)
    for i in range(9):
        d = V((u(-1, 1), u(-1, 0.93), u(0.28, 0.83))).normalized()
        leaf(greens, p + d * r * 0.43, d * r * u(0.56, 1.12), r * u(0.11, 0.27), pick(moss))
    for i in range(count):
        d = V((u(-1, 1), u(-1, 1), u(0.25, 1))).normalized()
        flower(p + d * r * u(0.96, 1.23), r * u(0.16, 0.37), pick(palette))


for side, x, h, z in [(-1, -3.83, 2.77, -5.1), (1, 3.72, 3.42, -5.62)]:
    # Small tilted evergreens on successive rock shelves.
    for i in range(32):
        dx = pick([-1, 1]) * u(0.34, 1.55)
        ground = h - u(0.12, 0.56) - abs(dx) * 0.5
        fir(x + dx, ground, z + 0.15, u(0.33, 0.64), True)
    for i in range(4):
        for sign in [-1, 1]:
            r = u(0.12, 0.23)
            xx = x + sign * (0.32 + r)
            y = h * (0.88 - i * 0.21)
            zz = z + 0.54 + i * 0.31
            clump(
                stone,
                (xx + sign * 0.17, y * 0.47 - 0.17, zz - 0.22),
                (0.31, y * 0.53 + 0.18, 0.31),
                pick(["2e4674", "425b71", "37556b"]),
                7,
            )
            clump(greens, (xx + sign * 0.14, y, zz - 0.19), (0.27, r * 0.67, 0.28), pick(moss), 7)
            fir(xx + sign * 0.08, y - 0.02, zz - 0.17, u(0.26, 0.54), True)
            spray(V((xx, y, zz)), r, petals if i % 2 else garden_colors[2], 12)
            for v in range(3):
                ox = xx + u(-r, r)
                oz = zz + r * 0.47
                vine = [V((ox + 0.032 * sin(j), y + 0.01 - 0.072 * j, oz + 0.031 * j)) for j in range(5)]
                tube(greens, vine, [0.01] * 5, "467831", 3)
                for j, p in enumerate(vine):
                    leaf(greens, p, V(((-1) ** j * 0.06, -0.082, 0.014)), 0.033, pick(moss))
                    if j < 3:
                        flower(p + front * 0.024, u(0.015, 0.038), pick(petals))
    # Threads of spray, a breaking crest and flecks of foam.
    for b in range(2):
        y0 = h if b == 0 else h * 0.48
        y1 = h * 0.48 if b == 0 else -0.31
        xx = x + b * 0.055 * side
        zz = z + b * 0.89
        for j in range(27):
            fall = u(0.04, 0.92)
            q = V((xx + u(-0.215, 0.215), y0 + (y1 - y0) * fall, zz + 0.49 + fall * 0.34))
            length = u(0.025, 0.23)
            w = u(0.002, 0.009)
            c = pick(["d9f9ff", "8becff", "f8ffff"])
            water.face(
                water.add(q - right * w, c),
                water.add(q - up * length + front * length * 0.12, c),
                water.add(q + right * w, c),
            )
        for j in range(32):
            r = u(0.008, 0.042)
            p = V((xx + u(-0.325, 0.325), y1 + u(0.016, 0.21), zz + u(0.79, 1.02)))
            clump(water, p, (r, r * 1.21, r), "c9faff", 4, 2)
    for j in range(9):
        p = V((side * (4.43 - j * 0.15), 5.05 + 0.45 * j * 0.15 + 0.25 * sin(j * 0.48), 1.86))
        spray(p, u(0.19, 0.33), petals, 13)
    for j in range(6):
        p = V((side * (4.46 + u(-0.13, 0.07)), 0.09 + j * 0.132, 3.3 + u(-0.2, 0.2)))
        spray(p, u(0.13, 0.28), pick(garden_colors), 11)
    # Foxgloves and golden stars at the edges of the path.
    for j in range(14):
        z0 = u(1.6, 8.2)
        p = V((side * (1.19 + 0.058 * z0 + u(0, 0.49)), -0.25, z0))
        q = p + V((u(-0.15, 0.15), u(0.24, 0.51), 0.07))
        tip = q + V((0.045 * side, u(0.12, 0.26), 0.04))
        tube(greens, [p, q, tip], [0.013, 0.009, 0.004], "649a22", 4)
        palette = pick(garden_colors)
        for i in range(7):
            t = i / 7
            dp = V((0.042 * (-1) ** i, 0, 0.014)) * (1 - t * 0.64)
            flower(q.lerp(tip, t) + dp, 0.046 - 0.028 * t, pick(palette))
        for i in range(5):
            leaf(
                greens, p.lerp(q, 0.48), V((u(-0.13, 0.13), u(0.12, 0.26), u(-0.12, 0.17))), 0.037, pick(moss)
            )


# Continue the ledge below the normal crop and dress the outside banks.
# Tall windows see the near face of the stone causeway and the weir.
for j in range(114):
    x = (j - 57) * (0.53 / 3)
    water.face(
        *[
            water.add((x + dx / 3, y, 11.285), paint(c) * (0.97 + 0.29 * sin(j * 12.07)))
            for dx, y, c in [
                (0, -0.37, "177abc"),
                (0, -7, "0b3655"),
                (0.53, -7, "164470"),
                (0.53, -0.37, "278dbe"),
            ]
        ]
    )
for i in range(8):
    for j in range(7):
        slab(
            stone,
            (j - 3) * 0.475 + i % 2 * 0.14,
            -0.25 - i * 0.44,
            11.19 + 0.013 * i,
            0.474,
            0.45,
            0.79,
            pick(granite),
            0.03,
            0.008,
        )
for side in (-1, 1):
    for j in range(26):
        x = side * u(4.83, 7.3)
        z = u(-3.1, 9)
        r = u(0.43, 0.96)
        clump(stone, (x, -0.48, z), (r, 0.74, r), pick(granite))
        clump(greens, (x, 0.05, z), (r, 0.52, r), pick(moss))
        if z < 0.3:
            fir(x, 0.26, z, u(1.1, 3.1), True)
    for j in range(9):
        x = side * (1.58 + 0.36 * j)
        z = u(9.51, 10.81)
        clump(stone, (x, -0.57, z), (0.53, 0.54, 0.53), pick(granite))
        spray(V((x, -0.23, z)), 0.35, pick(garden_colors), 9)
    for j in range(6):
        p = V((side * (4.61 - 0.24 * j), 5.44 + 0.084 * j, 1.43))
        spray(p, u(0.26, 0.37), petals, 12)


for side in (-1, 1):
    for j in range(19):
        p = V((side * (1.78 + j * 0.269), -0.357 + u(-0.07, 0.025), 11.26))
        clump(water, p, (0.22, 0.071, 0.126), pick(["56dbee", "99ecfa", "b7fff4"]), 5, 2)
        for k in range(3):
            start = p + V((u(-0.147, 0.147), -0.039, 0.07))
            end = start + V((u(-0.034, 0.034), u(-0.82, -0.18), 0.11))
            w = u(0.006, 0.024)
            water.face(
                water.add(start - right * w, "ddffff"),
                water.add(end, "5ed4f4"),
                water.add(start + right * w, "9beef9"),
            )


def grain():
    """Tileable dabs of color, with smaller flecks catching the sunlight."""
    noise = np.random.default_rng(82)
    size = 256
    flecks = np.zeros((size, size))
    for n, weight in [(8, 0.48), (16, 0.4), (32, 0.54), (64, 0.56), (128, 0.44), (256, 0.34)]:
        field = noise.normal(size=(n, n))
        a = np.arange(size) * n / size
        i = a.astype(int)
        t = a - i
        across = field[:, i] * (1 - t) + field[:, (i + 1) % n] * t
        flecks += weight * (across[i, :] * (1 - t[:, None]) + across[(i + 1) % n, :] * t[:, None])
    image = bpy.data.images.new("Gouache", width=size, height=size, alpha=False)
    pixels = np.ones((size, size, 4), dtype=np.float32)
    pixels[:, :, :3] = np.clip(0.911 + flecks[:, :, None] * [0.071, 0.063, 0.049], 0.36, 1)
    image.pixels.foreach_set(pixels.ravel())
    image.pack()
    return image


paper = grain()
# Visibility is evaluated on the finished geometry. Leave complete volumes
# in the source, but skip buried faces in the game export for this fixed camera.
points, faces = [], []
for layer in layers:
    start = len(points)
    faces.extend([tuple(start + i for i in f) for f in layer.faces])
    points.extend(layer.points)
terrain = BVHTree.FromPolygons(points, faces)
eye = V((0, pitch, 1)).normalized()
light = V((13, 11, 9)).normalized()


def visible(p):
    return terrain.ray_cast(p + eye * 0.004, eye, 40)[0] is None


def make_mesh(layer):
    mesh = bpy.data.meshes.new(layer.name)
    mesh.from_pydata([(x, -z, y) for x, y, z in layer.points], [], layer.faces, shade_flat=False)
    mesh.update()
    obj = bpy.data.objects.new(layer.name, mesh)
    scene.collection.objects.link(obj)
    mat = bpy.data.materials.new(layer.name)
    mat.use_backface_culling = False
    nodes = mat.node_tree.nodes
    shader = nodes.get("Principled BSDF")
    shader.inputs["Roughness"].default_value = 0.84
    color = nodes.new("ShaderNodeVertexColor")
    color.layer_name = "Color"
    color.location = (-480, 290)
    tint = color.outputs["Color"]
    if layer in (alps, hills, stone, greens, wood, water):
        coords = mesh.uv_layers.new()
        for loop in mesh.loops:
            x, y, z = layer.points[loop.vertex_index]
            if layer == water:
                coords.data[loop.index].uv = (x * 2.7, y * 0.49 - z * 0.18)
            else:
                coords.data[loop.index].uv = (x + 0.31 * z, y - 0.51 * z)
        tex = nodes.new("ShaderNodeTexImage")
        tex.image = paper
        tex.location = (-730, 440)
        blend = nodes.new("ShaderNodeMixRGB")
        blend.blend_type = "MULTIPLY"
        blend.inputs[0].default_value = 1
        blend.location = (-230, 390)
        mat.node_tree.links.new(tex.outputs[0], blend.inputs[1])
        mat.node_tree.links.new(tint, blend.inputs[2])
        tint = blend.outputs[0]
    mat.node_tree.links.new(tint, shader.inputs["Base Color"])
    if layer == glow:
        shader.inputs["Emission Color"].default_value = (1, 0.48, 0.065, 1)
        shader.inputs["Emission Strength"].default_value = layer.emission
    mesh.materials.append(mat)
    attr = mesh.color_attributes.new(name="Color", type="BYTE_COLOR", domain="POINT")
    for i, c in enumerate(layer.colors):
        p = layer.points[i]
        shade = 1.18
        if layer not in (glow, water, clouds, alps):
            if terrain.ray_cast(p + light * 0.022, light, 1.6)[0]:
                shade *= 0.80
            if terrain.ray_cast(p + up * 0.03, up, 0.45)[0]:
                shade *= 0.77
        attr.data[i].color = (*(c * shade), 1)
    print(layer.name, len(mesh.vertices), sum(len(f) - 2 for f in layer.faces))
    return obj


objects = [make_mesh(layer) for layer in layers]
bpy.ops.file.pack_all()
bpy.ops.wm.save_as_mainfile(filepath=str(out / "garden.blend"), compress=True)
for layer, obj in zip(layers, objects):
    # Check the center plus samples just inside each corner. Keep every
    # large face to span small openings between the leaves.
    mesh = obj.data
    keep = []
    for face in layer.faces:
        vs = [layer.points[i] for i in face]
        middle = sum(vs, V((0, 0, 0))) / len(vs)
        if (
            max((v - middle).length_squared for v in vs) > 0.081
            or visible(middle)
            or any(visible(v.lerp(middle, 0.025)) for v in vs)
            or any(visible(v.lerp(vs[i - 1], 0.5)) for i, v in enumerate(vs))
        ):
            keep.append(True)
        else:
            keep.append(False)
    bm = bmesh.new()
    bm.from_mesh(mesh)
    hidden = [f for f, k in zip(bm.faces, keep) if not k]
    bmesh.ops.delete(bm, geom=hidden, context="FACES")
    bm.to_mesh(mesh)
    bm.free()
    mesh.update()
    print(layer.name, "visible", len(mesh.loop_triangles))

bpy.ops.export_scene.gltf(
    filepath=str(out / "garden.glb"),
    export_format="GLB",
    export_yup=True,
    export_vertex_color="ACTIVE",
    export_animations=False,
)

# Preview the GLB itself, including its color and texture bindings.
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
bpy.ops.import_scene.gltf(filepath=str(out / "garden.glb"))


def point(obj, xyz, target):
    obj.location = (xyz[0], -xyz[2], xyz[1])
    obj.rotation_euler = (
        (V((target[0], -target[2], target[1])) - obj.location).to_track_quat("-Z", "Y").to_euler()
    )


bpy.ops.object.camera_add()
scene.camera = bpy.context.object
scene.camera.data.type = "ORTHO"
scene.camera.data.ortho_scale = 8.85
point(scene.camera, (0, 3.8, 12), (0, 2.32, 0))
bpy.ops.object.light_add(type="SUN")
sun = bpy.context.object
sun.data.energy = 3.35
sun.data.angle = 0.14
sun.data.color = (1, 0.79, 0.53)
point(sun, (13, 11, 9), (0, 0, 0))
scene.world = bpy.data.worlds.new("Hillside")
bg = scene.world.node_tree.nodes.get("Background")
bg.inputs[0].default_value = (0.65, 0.79, 1, 1)
bg.inputs[1].default_value = 0.47
world = scene.world.node_tree
sky = world.nodes.new("ShaderNodeBackground")
sky.inputs[0].default_value = (0.23, 0.59, 1, 1)
rays = world.nodes.new("ShaderNodeLightPath")
blend = world.nodes.new("ShaderNodeMixShader")
world.links.new(rays.outputs["Is Camera Ray"], blend.inputs[0])
world.links.new(bg.outputs[0], blend.inputs[1])
world.links.new(sky.outputs[0], blend.inputs[2])
world.links.new(blend.outputs[0], world.nodes.get("World Output").inputs[0])
scene.render.engine = "CYCLES"

scene.cycles.samples = 5
scene.cycles.use_denoising = True
scene.cycles.max_bounces = 2
scene.render.resolution_x = 1200
scene.render.resolution_y = 950
scene.render.resolution_percentage = 100
scene.view_settings.view_transform = "Standard"
scene.render.filepath = str(out / "garden.png")
bpy.ops.render.render(write_still=True)

# Optional building is for a second composition proof only.
args = sys.argv[sys.argv.index("--") + 1 :]
if len(args) > 1:
    bpy.ops.import_scene.gltf(filepath=str(Path(args[1]).resolve()))
    scene.render.filepath = str(out / "composition.png")
    bpy.ops.render.render(write_still=True)

    scene.camera.data.ortho_scale = 12
    scene.render.filepath = str(out / "wide.png")
    bpy.ops.render.render(write_still=True)
