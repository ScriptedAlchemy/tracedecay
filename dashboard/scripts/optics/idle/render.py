"""Model an unloaded dashboard instrument and bake its transparent WebP."""

from math import cos, sin, radians, tau, pi
from pathlib import Path
from subprocess import run
import sys

import bpy
import numpy as np
from mathutils import Vector

out_dir, subject, *samples = sys.argv[sys.argv.index("--") + 1 :]
out = Path(out_dir).resolve()
out.mkdir(exist_ok=True, parents=True)
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.context.preferences.filepaths.save_version = 0
scene = bpy.context.scene
scene.name = subject.title()
scene.render.engine = "CYCLES"
scene.cycles.samples = int(samples[0]) if samples else 40
scene.cycles.seed = 37
scene.cycles.use_denoising = True
scene.cycles.sample_clamp_indirect = 6
scene.cycles.max_bounces = 12
scene.cycles.transmission_bounces = 10
scene.render.film_transparent = True
scene.render.resolution_x = 800
scene.render.resolution_y = 520
scene.render.image_settings.color_mode = "RGBA"
scene.render.filepath = str(out / f"{subject}.png")
scene.view_settings.look = "AgX - Medium High Contrast"
scene.world = bpy.data.worlds.new("Studio")
scene.world.color = (0.075, 0.108, 0.175)
X = (1, 0, 0)
Y = (0, 1, 0)
Z = (0, 0, 1)
front = (0, -1, 0)
sides = (-1, 1)


def finish(name, rgb, metal, rough, grain=0, transmission=0, sheen=0):
    m = bpy.data.materials.new(name)
    m.diffuse_color = (*rgb, 1)
    tree = m.node_tree
    p = tree.nodes["Principled BSDF"].inputs
    p["Base Color"].default_value = m.diffuse_color
    p["Metallic"].default_value = metal
    p["Roughness"].default_value = rough
    p["Transmission Weight"].default_value = transmission
    p["Coat Weight"].default_value = 0.2 if not sheen else 0
    p["Sheen Weight"].default_value = sheen
    if grain:
        noise = tree.nodes.new("ShaderNodeTexNoise")
        noise.location = (-770, 0)
        noise.inputs["Scale"].default_value = grain
        noise.inputs["Detail"].default_value = 4
        coord = tree.nodes.new("ShaderNodeTexCoord")
        coord.location = (-1010, 0)
        tree.links.new(coord.outputs["Object"], noise.inputs[0])
        bump = tree.nodes.new("ShaderNodeBump")
        bump.location = (-305, -245)
        bump.inputs["Strength"].default_value = 0.135
        bump.inputs["Distance"].default_value = 0.004
        tree.links.new(noise.outputs[0], bump.inputs["Height"])
        tree.links.new(bump.outputs[0], p["Normal"])
        ramp = tree.nodes.new("ShaderNodeValToRGB")
        ramp.location = (-480, 200)
        for stop, v, brightness in zip(ramp.color_ramp.elements, (0.3, 0.7), (0.52, 1.18)):
            stop.position = v
            stop.color = (*(x * brightness for x in rgb), 1)
        tree.links.new(noise.outputs[0], ramp.inputs[0])
        tree.links.new(ramp.outputs[0], p["Base Color"])
    return m


brass = finish("Turned brass", (0.91, 0.433, 0.117), 0.91, 0.235, 74)
gold = finish("Polished arris", (1, 0.64, 0.262), 0.94, 0.166)
bronze = finish("Antique bronze", (0.42, 0.143, 0.046), 0.86, 0.32, 9)
silver = finish("Nickel", (0.65, 0.786, 0.891), 0.92, 0.22, 107)
steel = finish("Gunmetal", (0.134, 0.214, 0.28), 0.84, 0.28, 84)
ink = finish("Midnight enamel", (0.013, 0.037, 0.059), 0.54, 0.255, 92)
black = finish("Vulcanite", (0.004, 0.008, 0.013), 0.125, 0.46, 112)
teal = finish("Sea glass", (0.016, 0.71, 0.632), 0.1, 0.089, transmission=0.66)
jade = finish("Peacock enamel", (0.006, 0.318, 0.305), 0.45, 0.205)
ivory = finish("Porcelain", (0.866, 0.748, 0.506), 0.13, 0.235)


def assembly(name):
    global group
    group = bpy.data.collections.new(name)
    scene.collection.children.link(group)


def add(name, data, pos):
    ob = bpy.data.objects.new(name, data)
    group.objects.link(ob)
    ob.location = pos
    return ob


def mesh(name, pos, verts, faces, mat, b=0, smooth=False):
    data = bpy.data.meshes.new(name)
    data.from_pydata(verts, [], faces)
    data.materials.append(mat)
    data.update()
    ob = add(name, data, pos)
    if b or smooth:
        data.polygons.foreach_set("use_smooth", np.ones(len(data.polygons), dtype=bool))
    if b:
        mod = ob.modifiers.new("Rolled edge", "BEVEL")
        mod.width = b
        mod.segments = 4
        mod.harden_normals = True
        ob.modifiers.new("Surface normals", "WEIGHTED_NORMAL")
    return ob


def box(name, pos, size, mat, b=0.018, turn=0):
    x, y, z = [v * 0.5 for v in size]
    verts = [(i * x, j * y, k * z) for k in sides for i, j in ((-1, -1), (1, -1), (1, 1), (-1, 1))]
    faces = [(3, 2, 1, 0), (4, 5, 6, 7)] + [(i, (i + 1) % 4, 4 + (i + 1) % 4, i + 4) for i in range(4)]
    ob = mesh(name, pos, verts, faces, mat, b)
    ob.rotation_euler.z = turn
    return ob


def angles(n):
    return (tau * i / n for i in range(n))


def lathe(name, pos, profile, mat, axis=Z, b=0, n=80, closed=False):
    verts = [(r * cos(a), r * sin(a), z) for r, z in profile for a in angles(n)]
    faces = []
    for j in range(len(profile) - 1 + int(closed)):
        for i in range(n):
            a = j * n + i
            c = j * n + (i + 1) % n
            faces.append((a, c, (c + n) % len(verts), (a + n) % len(verts)))
    if not closed:
        faces.extend([tuple(reversed(range(n))), tuple(range(len(verts) - n, len(verts)))])
    ob = mesh(name, pos, verts, faces, mat, b, True)
    ob.rotation_euler = Vector(axis).to_track_quat("Z", "Y").to_euler()
    return ob


def disc(name, pos, r, h, mat, axis=Z, b=0.012, n=64):
    return lathe(name, pos, [(r, -h / 2), (r, h / 2)], mat, axis, b, n)


def ring(name, pos, r, width, h, mat, axis=Z, b=0.008):
    return lathe(
        name,
        pos,
        [(r, -h / 2), (r, h / 2), (r - width, h / 2), (r - width, -h / 2)],
        mat,
        axis,
        b,
        112,
        True,
    )


def wire(name, pts, r, mat):
    curve = bpy.data.curves.new(name, "CURVE")
    curve.dimensions = "3D"
    curve.bevel_depth = r
    curve.bevel_resolution = 2
    curve.use_fill_caps = True
    path = curve.splines.new("POLY")
    path.points.add(len(pts) - 1)
    path.points.foreach_set("co", [x for pt in pts for x in (*pt, 1)])
    curve.materials.append(mat)
    return add(name, curve, (0, 0, 0))


def screw(pos, r=0.052, axis=Z):
    disc("Bezel", pos, r * 1.28, 0.019, black, axis, n=24)
    disc("Slotted head", Vector(pos) + Vector(axis) * 0.012, r, 0.028, silver, axis, n=24)
    slot = box("Slot", Vector(pos) + Vector(axis) * 0.026, (1.48 * r, 0.27 * r, 0.005), black, 0.001)
    slot.rotation_euler = Vector(axis).to_track_quat("Z", "Y").to_euler()
    slot.rotation_euler.rotate_axis("Z", sum(pos) * 4)


def knob(pos, r, h):
    x, y, z = pos
    disc("Escutcheon", pos, r * 1.24, 0.046, black)
    disc("Knurled knob", (x, y, z + h / 2), r, h, brass)
    for a in angles(36):
        box(
            "Flute",
            (x + r * cos(a), y + r * sin(a), z + h * 0.48),
            (0.023, 0.019, h * 0.73),
            gold,
            0.005,
            a,
        )
    disc("Cap", (x, y, z + h), r * 0.87, 0.035, ink)
    ring("Spun edge", (x, y, z + h + 0.019), r * 0.74, 0.011, 0.006, brass)


def sessions():
    assembly("Portable open deck")
    wood = finish("Rosewood", (0.205, 0.048, 0.023), 0.18, 0.32, 12)
    box("Body", (0, 0, 0.36), (6.1, 4.32, 0.72), ink, 0.19)
    box("Seal", (0, 0, 0.62), (6.135, 4.35, 0.061), brass, 0.027)
    box("Face", (0, 0, 0.741), (6.01, 4.22, 0.133), steel, 0.066)
    box("Transport bed", (0, 0.47, 0.812), (5.83, 3.13, 0.05), ink, 0.025)
    for s in sides:
        box("Veneer grip", (3.07 * s, 0, 0.495), (0.257, 4.39, 0.86), wood, 0.086)
        box("Inlaid strip", (3.015 * s, 0, 0.927), (0.021, 4.07, 0.009), brass)
        for y in (-1.91, 1.91):
            screw((2.86 * s, y, 0.81))
            disc("Foot", (s * 2.68, y, 0.033), 0.19, 0.16, black)
        for j in range(12):
            box("Air intake", (s * (1.47 + j * 0.11), -2.163, 0.327), (0.054, 0.023, 0.291), black)
        box("Latch", (s * 1.06, -2.222, 0.325), (0.22, 0.27, 0.321), brass, 0.047)
        screw((s * 1.06, -2.36, 0.324), axis=front)
    box("Handle", (0, -2.418, 0.325), (2.19, 0.215, 0.23), black, 0.086)
    for s in sides:
        assembly("Supply" if s < 0 else "Take-up")
        x = 1.411 * s
        y = 0.581
        disc("Turntable", (x, y, 0.861), 1.35, 0.063, black)
        for z, mat in ((0.928, steel), (1.287, silver)):
            ring("Flange", (x, y, z), 1.316, 0.166, 0.065, mat)
            ring("Fine lip", (x, y, z + 0.036), 1.28, 0.021, 0.012, gold)
            ring("Bead", (x, y, z + 0.035), 1.174, 0.019, 0.014, steel)
            disc("Lock plate", (x, y, z), 0.55, 0.075, mat)
            for a in angles(3):
                a += s * 0.45
                box(
                    "Web", (x + 0.82 * cos(a), y + 0.82 * sin(a), z), (0.78, 0.355, 0.06), mat, 0.029, a
                )
                box(
                    "Recess",
                    (x + 0.87 * cos(a), y + 0.87 * sin(a), z + 0.03),
                    (0.4, 0.125, 0.014),
                    steel,
                    0.006,
                    a,
                )
                screw((x + 0.612 * cos(a), y + 0.612 * sin(a), z + 0.03), 0.035)
        disc("Bare core", (x, y, 1.11), 0.49, 0.33, bronze)
        disc("Spring seat", (x, y, 1.34), 0.441, 0.057, brass)
        disc("Reel lock", (x, y, 1.388), 0.34, 0.086, ink)
        ring("Turned ring", (x, y, 1.435), 0.302, 0.025, 0.018, gold)
        disc("Axle", (x, y, 1.475), 0.144, 0.13, silver, n=6)
        disc("Bore", (x, y, 1.541), 0.072, 0.009, black)
    assembly("Heads and controls")
    for s in sides:
        for x, y, r in ((2.45, -0.792, 0.15), (0.94, -0.795, 0.198), (0.62, -0.948, 0.095)):
            disc("Capstan", (x * s, y, 1.026), r, 0.36, black)
            disc("Guide crown", (x * s, y, 1.208), r * 1.05, 0.06, silver)
            screw((x * s, y, 1.24), 0.036)
        knob((2.34 * s, -1.563, 0.829), 0.284, 0.242)
        for x in (1.56, 1.815):
            ring("Jack", (x * s, -1.689, 0.837), 0.105, 0.047, 0.045, brass)
            disc("Socket", (x * s, -1.689, 0.826), 0.062, 0.032, black)
    box("Pickup", (0, -0.842, 1.033), (1.012, 0.421, 0.402), steel, 0.084)
    box("Shield", (0, -0.845, 1.235), (0.912, 0.344, 0.046), brass, 0.022)
    for i in range(-4, 5):
        box("Slot", (i * 0.084, -0.845, 1.259), (0.04, 0.22, 0.012), ink)
    box("Key bed", (0, -1.63, 0.834), (2.76, 0.609, 0.088), black, 0.036)
    for i in range(6):
        box(
            "Piano key",
            ((i - 2.5) * 0.44, -1.63, 0.965),
            (0.389, 0.54, 0.201),
            [jade, silver, silver, silver, silver, brass][i],
            0.044,
        )
    return (-6, -16, 13.8), 0.67


def costs():
    assembly("Foot and standard")
    lathe(
        "Bell foot",
        (0, 0, 0),
        [
            (1.09, 0),
            (1.09, 0.1),
            (0.975, 0.18),
            (0.95, 0.25),
            (0.73, 0.29),
            (0.65, 0.375),
            (0.57, 0.396),
            (0.425, 0.48),
            (0.355, 0.59),
        ],
        ink,
        b=0.024,
    )
    for z, r, h, m in (
        (0.087, 1.098, 0.047, brass),
        (0.222, 0.976, 0.042, bronze),
        (0.268, 0.904, 0.024, gold),
        (0.376, 0.661, 0.044, brass),
        (0.48, 0.438, 0.048, gold),
        (0.582, 0.388, 0.12, brass),
    ):
        disc("Moulding", (0, 0, z), r, h, m)
    for a in angles(8):
        screw((0.796 * cos(a), 0.796 * sin(a), 0.279), 0.037)
    lathe(
        "Tapered stem",
        (0, 0, 0),
        [
            (0.312, 0.61),
            (0.304, 0.75),
            (0.222, 0.894),
            (0.187, 1.18),
            (0.155, 2.47),
            (0.184, 2.65),
            (0.29, 2.86),
            (0.295, 3.24),
            (0.203, 3.39),
            (0.14, 3.47),
        ],
        brass,
        b=0.019,
    )
    for a in angles(18):
        wire(
            "Fluting",
            [(0.191 * cos(a), 0.191 * sin(a), 1.102), (0.158 * cos(a), 0.158 * sin(a), 2.432)],
            0.018,
            bronze,
        )
    for z, r, h, m in (
        (0.72, 0.327, 0.077, bronze),
        (0.833, 0.279, 0.052, gold),
        (0.971, 0.24, 0.064, ink),
        (1.102, 0.233, 0.081, brass),
        (2.49, 0.208, 0.083, brass),
        (2.61, 0.24, 0.078, ink),
        (2.73, 0.273, 0.049, gold),
        (2.855, 0.338, 0.132, bronze),
        (3.393, 0.238, 0.079, brass),
    ):
        disc("Ferrule", (0, 0, z), r, h, m)
    lathe(
        "Finial",
        (0, 0, 3.394),
        [(0.114, 0), (0.121, 0.07), (0.185, 0.195), (0.17, 0.26), (0.043, 0.383)],
        gold,
        b=0.027,
    )
    assembly("Equal arm beam")
    for s in sides:
        lathe(
            "Cantilever",
            (0, 0, 3.123),
            [(0.17, 0.14), (0.146, 0.426), (0.109, 0.8), (0.064, 1.81), (0.083, 2.21), (0.087, 2.464)],
            brass,
            (s, 0, 0),
            0.018,
        )
        for sign in sides:
            wire(
                "Bow truss",
                [
                    (s * (0.183 + 2.267 * t), 0, 3.123 + sign * (0.277 * (1 - t) ** 1.52 + 0.035))
                    for t in np.linspace(0, 1, 55)
                ],
                0.033,
                gold,
            )
        for x, r in ((0.506, 0.237), (1.28, 0.146), (2.178, 0.108)):
            disc("Brace", (s * x, 0, 3.123), r, 0.068, bronze, X)
        disc("End bearing", (s * 2.45, 0, 3.123), 0.143, 0.216, brass, Y)
        screw((s * 2.45, -0.108, 3.123), 0.077, front)
    for y, r, h, m in (
        (-0.255, 0.343, 0.242, bronze),
        (-0.39, 0.291, 0.085, brass),
        (-0.44, 0.242, 0.062, ink),
        (-0.475, 0.164, 0.028, jade),
    ):
        disc("Fulcrum", (0, y, 3.123), r, h, m, front)
    lathe(
        "Cabochon",
        (0, -0.491, 3.123),
        [(0.16, 0), (0.15, 0.062), (0.094, 0.106), (0.023, 0.119)],
        teal,
        front,
    )
    ring("Clevis", (0, -0.479, 3.123), 0.199, 0.03, 0.044, gold, front)
    for s in sides:
        assembly("Suspended dish")
        x = s * 2.45
        ring("Hanger", (x, 0, 2.959), 0.132, 0.034, 0.046, gold, front)
        lathe(
            "Pendant",
            (x, 0, 2.627),
            [(0.053, 0), (0.09, 0.058), (0.061, 0.133), (0.047, 0.245)],
            brass,
            b=0.008,
        )
        lathe(
            "Hammered pan",
            (x, 0, 0),
            [
                (0.267, 0.435),
                (0.494, 0.47),
                (0.77, 0.566),
                (0.978, 0.706),
                (1.061, 0.81),
                (1.046, 0.848),
                (0.993, 0.817),
                (0.915, 0.732),
                (0.738, 0.614),
                (0.453, 0.52),
                (0.263, 0.493),
            ],
            brass,
            b=0.019,
            n=144,
        )
        ring("Rolled lip", (x, 0, 0.831), 1.08, 0.081, 0.068, gold, b=0.027)
        ring("Chased band", (x, 0, 0.762), 1.047, 0.037, 0.033, bronze)
        for a in angles(3):
            a += pi / 2
            px = x + 1.034 * cos(a)
            py = 1.034 * sin(a)
            ring("Eyelet", (px, py, 0.877), 0.067, 0.023, 0.035, brass, (-sin(a), cos(a), 0))
            end = Vector((px, py, 0.923))
            start = Vector((x, 0, 2.684))
            wire("Suspension", [end, start], 0.018, gold)
            for t in (0.044, 0.937):
                disc("Crimp", end.lerp(start, t), 0.035, 0.166, bronze, start - end, n=20)
    return (5, -18, 7.3), 1.69


def loom():
    assembly("Loom frame")
    wood = finish("Ebonised oak", (0.103, 0.044, 0.024), 0.23, 0.317, 6)
    for s in sides:
        x = s * 2.536
        box("Shoe", (x, 0, 0.185), (0.471, 2.66, 0.343), wood, 0.085)
        box("Iron sole", (x, 0, 0.067), (0.478, 2.69, 0.117), ink, 0.052)
        box("Upright", (x, 0.319, 1.606), (0.357, 0.41, 2.978), wood, 0.055)
        box("Inset", (x, 0.11, 1.535), (0.237, 0.042, 2.31), ink)
        for y in (-1.113, 1.113):
            box("End cap", (x, y, 0.185), (0.491, 0.213, 0.37), brass, 0.038)
            screw((x, y, 0.373))
        for z in (0.466, 2.149, 2.954):
            box("Cuff", (x, 0.319, z), (0.398, 0.452, 0.147), brass, 0.03)
        for z in (0.677, 1.996, 2.916):
            screw((x, 0.067, z), 0.077, front)
        for y in (-0.93, 0.955):
            wire("Stay", [(x, y, 0.305), (x, 0.318, 1.52)], 0.092, bronze)
        box("Front bearing", (x, -0.925, 0.636), (0.343, 0.481, 0.813), ink, 0.085)
        disc("Axle collar", (s * 2.729, -0.925, 0.865), 0.232, 0.112, brass, X)
        disc("Cap", (s * 2.785, -0.925, 0.865), 0.119, 0.123, steel, X, n=6)
    assembly("Empty cloth beam")
    disc("Take-up", (0, -0.925, 0.861), 0.194, 5.144, wood, X)
    for s in sides:
        for x, r, m in ((2.301, 0.228, brass), (2.176, 0.21, bronze), (2.081, 0.2, gold)):
            disc("Band", (s * x, -0.925, 0.861), r, 0.069, m, X)
    box("Shuttle race", (0, -0.312, 0.996), (4.804, 0.511, 0.141), steel, 0.04)
    box("Lip", (0, -0.547, 1.065), (4.63, 0.064, 0.057), gold)
    box("Lower rail", (0, 0.648, 0.34), (4.963, 0.298, 0.33), ink, 0.048)
    assembly("Reed")
    for z in (1.148, 2.035):
        box("Reed bar", (0, 0.166, z), (4.84, 0.199, 0.134), brass, 0.033)
        box("Inlay", (0, 0.064, z), (4.523, 0.011, 0.036), bronze, 0.005)
    for i in range(-23, 24):
        x = i * 0.096
        for z in (1.371, 1.811):
            disc("Heddle", (x, 0.16, z), 0.021, 0.366, steel if i % 4 else silver, n=12)
        ring(
            "Thread eye",
            (x, 0.16, 1.59),
            0.045,
            0.014,
            0.024,
            brass if i % 4 == 0 else steel,
            front,
            b=0.004,
        )
    assembly("Creel")
    disc("Spindle", (0, 0.32, 2.679), 0.082, 5.89, steel, X)
    for s in sides:
        disc("End nut", (s * 2.811, 0.32, 2.679), 0.169, 0.182, brass, X, n=8)
    for i, (name, rgb) in enumerate(
        (
            ("Iris", (0.308, 0.102, 0.714)),
            ("Lagoon", (0.007, 0.545, 0.454)),
            ("Saffron", (0.815, 0.342, 0.04)),
        )
    ):
        assembly(name + " silk bobbin")
        x = (i - 1) * 1.541
        y, z = 0.32, 2.679
        yarn = finish(name, rgb, 0.391, 0.28, 148, sheen=0.065)
        fibre = finish(name + " lustre", tuple(1.36 * v for v in rgb), 0.49, 0.241, sheen=0.045)
        disc("Core", (x, y, z), 0.143, 1.484, bronze, X)
        for s in sides:
            disc("Flange", (x + s * 0.623, y, z), 0.504, 0.092, brass, X, b=0.024, n=96)
            disc("Cheek", (x + s * 0.685, y, z), 0.392, 0.047, ink, X)
            ring("Bead", (x + s * 0.71, y, z), 0.312, 0.026, 0.021, gold, X)
        disc("Winding", (x, y, z), 0.405, 1.159, yarn, X)
        for j in range(54):
            r = 0.41 + 0.007 * cos(j * 1.61)
            wire(
                "Filament",
                [
                    (
                        x + (j - 26.5) * 0.021 + 0.016 * sin(2 * a + j * 0.073),
                        y + r * cos(a),
                        z + r * sin(a),
                    )
                    for a in np.linspace(0, tau, 74)
                ],
                0.013,
                fibre if j % 5 == 0 else yarn,
            )
        for j in range(13):
            wire(
                "Cross wound silk",
                [
                    (x + 0.57 * cos(2 * a + j * 0.55), y + 0.425 * cos(a), z + 0.425 * sin(a))
                    for a in np.linspace(0, tau, 172)
                ],
                0.006,
                fibre if j % 3 == 0 else yarn,
            )
    assembly("Hand wheel")
    hub = Vector((2.931, -0.925, 0.865))
    for r, w, m in ((0.696, 0.089, bronze), (0.674, 0.028, gold), (0.582, 0.017, brass)):
        ring("Wheel rim", hub, r, w, 0.127, m, X)
    for a in angles(6):
        wire("Spoke", [hub, hub + Vector((0, 0.644 * cos(a), 0.644 * sin(a)))], 0.042, brass)
    disc("Boss", hub, 0.176, 0.274, brass, X)
    screw((3.077, -0.925, 0.865), 0.086, X)
    disc("Crank", (3.098, -1.461, 1.206), 0.074, 0.39, brass, X)
    disc("Grip", (3.295, -1.461, 1.206), 0.105, 0.294, wood, X, b=0.046)
    return (9, -17, 8.2), 1.64


def delivery():
    assembly("Turnout")
    wood = finish("Creosote", (0.122, 0.069, 0.042), 0.26, 0.403, 14)
    red = finish("Vermilion lacquer", (0.735, 0.05, 0.018), 0.32, 0.228)

    def offset(x):
        return -0.127 * max(0, x + 1.35) ** 2

    def rail(side, branch, a, b):
        for z, width, depth, m in (
            (0.196, 0.183, 0.057, steel),
            (0.276, 0.065, 0.131, bronze),
            (0.375, 0.118, 0.084, silver),
        ):
            verts = []
            faces = []
            for i, x in enumerate(np.linspace(a, b, 76)):
                center = offset(x) if branch else 0
                slope = -0.254 * max(0, x + 1.35) if branch else 0
                scale = (1 + slope * slope) ** 0.5
                y = center + side * 0.622 * scale
                for dy, dz in ((-1, -1), (1, -1), (1, 1), (-1, 1)):
                    verts.append((x, y + dy * width * scale / 2, z + dz * depth / 2))
                if i:
                    for j in range(4):
                        u, v = (i - 1) * 4 + j, (i - 1) * 4 + (j + 1) % 4
                        faces.append((u, v, v + 4, u + 4))
            faces.extend([(3, 2, 1, 0), (300, 301, 302, 303)])
            mesh("Bright rail", (0, 0, 0), verts, faces, m, 0.014)

    for s in sides:
        rail(s, False, -3.8, 3.8)
        rail(s, True, -0.934, 3.22 + 0.441 * s)
    for i in range(17):
        x = (i - 8) * 0.449
        long_tie = i in (3, 4, 5)
        back = 1.81 if long_tie else 1.075
        near = (
            -1.687
            if long_tie
            else (
                -2.696
                if x > 3.22
                else -2.203
                if x > 2.815
                else -1.075 + (offset(x) - 0.283 if 0.37 < x < 3.22 else 0)
            )
        )
        box("Sleeper", (x, (near + back) / 2, 0.074), (0.312, back - near, 0.164), wood, 0.039)
        lines = [-0.622, 0.622]
        if x > -0.1:
            for s in sides:
                y = offset(x) + s * 0.622 * (1 + (0.254 * (x + 1.35)) ** 2) ** 0.5
                if x < 3.22 + 0.441 * s and y > near + 0.12 and min(abs(y - v) for v in lines) > 0.275:
                    lines.append(y)
        for y in lines:
            box("Fishplate", (x, y, 0.169), (0.248, 0.417, 0.043), steel, 0.014)
            for s in sides:
                disc("Spike", (x, y + s * 0.155, 0.207), 0.048, 0.057, brass, n=6)
    assembly("Barrier gearbox")
    x = -1.801
    for y in (-1.314, 1.373):
        box("Pedestal", (x, y, 0.276), (1.016, 0.666, 0.205), ink, 0.052)
        box("Plinth", (x, y, 0.405), (0.832, 0.564, 0.063), brass, 0.024)
        for i in sides:
            for j in sides:
                screw((x + i * 0.343, y + j * 0.199, 0.437), 0.049)
        box("Column", (x, y, 0.887), (0.412, 0.394, 0.93), steel, 0.066)
        for z in (0.532, 0.61, 1.206):
            box("Band", (x, y, z), (0.437, 0.423, 0.073), brass, 0.024)
    box("Gear housing", (x, 1.373, 1.264), (0.546, 0.612, 1.174), ink, 0.093)
    box("Hood", (x, 1.373, 1.873), (0.593, 0.655, 0.169), brass, 0.065)
    for z in (0.884, 0.97, 1.056):
        box("Cooling slot", (x - 0.276, 1.373, z), (0.02, 0.387, 0.044), steel)
    box("Arm rest", (x - 0.321, -1.314, 1.311), (0.577, 0.443, 0.132), brass, 0.044)
    x -= 0.371
    box("Closed arm", (x, 0.241, 1.539), (0.18, 3.849, 0.328), ivory, 0.036)
    for y in np.arange(-1.362, 1.97, 0.502):
        stripe = box("Warning stripe", (x, y, 1.539), (0.187, 0.248, 0.334), red, 0.013)
        for vert in stripe.data.vertices:
            vert.co.y += vert.co.z * 0.487
    for z in (1.368, 1.71):
        box("Capping", (x, 0.241, z), (0.2, 3.903, 0.039), brass, 0.014)
    box("Counterpoise", (x, 1.995, 1.539), (0.417, 0.482, 0.566), ink, 0.065)
    for y in (1.858, 2.134):
        box("Belt", (x, y, 1.539), (0.429, 0.059, 0.578), brass)
    for dx, r, h, m in (
        (0, 0.343, 0.311, bronze),
        (-0.169, 0.293, 0.083, brass),
        (-0.226, 0.216, 0.061, ink),
        (-0.267, 0.126, 0.071, silver),
    ):
        disc("Pivot", (x + dx, 1.373, 1.539), r, h, m, X)
    screw((x - 0.317, 1.373, 1.539), 0.078, (-1, 0, 0))
    for s in sides:
        disc("Reflector rim", (x + s * 0.117, -0.079, 1.539), 0.253, 0.093, brass, X)
        disc("Reflector", (x + s * 0.172, -0.079, 1.539), 0.21, 0.055, red, X, b=0.027)
    assembly("Switch stand")
    box("Bedplate", (0.08, 1.136, 0.235), (0.881, 0.679, 0.155), steel, 0.037)
    lathe(
        "Points lever",
        (0.08, 1.136, 0.301),
        [(0.311, 0), (0.31, 0.089), (0.149, 0.21), (0.106, 0.616), (0.152, 0.689), (0.152, 0.833)],
        ink,
        b=0.023,
    )
    for z in (0.419, 0.899, 1.144):
        disc("Locking ring", (0.08, 1.136, z), 0.185, 0.064, brass)
    wire("Handle", [(0.08, 1.136, 1.18), (0.442, 1.136, 1.642)], 0.046, silver)
    disc("Grip", (0.442, 1.136, 1.642), 0.098, 0.375, brass, Y, b=0.041)
    return (-16, -16, 17.6), 0.66


def knowledge():
    assembly("Swing archive")
    violet = finish("Violet crystal", (0.31, 0.067, 0.748), 0.06, 0.047, transmission=0.921)
    silica = finish("Lilac silica", (0.659, 0.447, 0.965), 0.068, 0.108, transmission=0.89)
    iris = finish("Indigo lacquer", (0.043, 0.013, 0.134), 0.58, 0.211, 67)
    x = -1.787
    lathe(
        "Weighted foot",
        (x, 0, 0),
        [(0.97, 0.028), (0.97, 0.145), (0.889, 0.204), (0.798, 0.316), (0.516, 0.357), (0.417, 0.514)],
        ink,
        b=0.035,
    )
    for z, r, h, m in (
        (0.116, 0.988, 0.06, brass),
        (0.236, 0.898, 0.037, gold),
        (0.344, 0.66, 0.041, bronze),
        (0.45, 0.501, 0.08, brass),
        (1.47, 0.281, 2.119, steel),
        (2.527, 0.41, 0.13, brass),
        (2.604, 0.347, 0.057, ink),
    ):
        disc("Ferrule", (x, 0, z), r, h, m)
    for a in angles(32):
        disc("Spline", (x + 0.277 * cos(a), 0.277 * sin(a), 1.491), 0.021, 2.07, brass, n=12)
    ring("Cabochon setting", (x, 0, 2.63), 0.311, 0.047, 0.039, gold)
    disc("Backing", (x, 0, 2.636), 0.267, 0.021, jade)
    lathe(
        "Aquamarine",
        (x, 0, 2.65),
        [(0.267, 0), (0.247, 0.067), (0.19, 0.109), (0.106, 0.145), (0.025, 0.155)],
        teal,
    )
    for i in range(4):
        assembly("Specimen drawer " + str(i + 1))
        z = 0.701 + i * 0.536
        a = radians(-49 + i * 23)

        def place(u, v, d):
            return (x + u * cos(a) - v * sin(a), u * sin(a) + v * cos(a), z + d)

        for dz, r, h, m in (
            (0, 0.419, 0.36, bronze),
            (0.181, 0.432, 0.058, gold),
            (-0.18, 0.434, 0.061, brass),
            (0, 0.43, 0.207, ink),
        ):
            disc("Sleeve", place(0, 0, dz), r, h, m)
        box("Hinge", place(0.812, 0, 0), (1.14, 0.531, 0.238), brass, 0.083, a)
        box("Enamel", place(0.905, 0, 0.116), (0.815, 0.342, 0.051), iris, 0.023, a)
        for u in (0.614, 1.23):
            screw(place(u, 0, 0.148))
        # The glass bottom and raised lip form a single open, empty well.
        center = 2.63
        lathe(
            "Violet glass dish",
            place(center, 0, 0),
            [
                (1.29, -0.113),
                (1.403, -0.062),
                (1.403, 0.14),
                (1.356, 0.206),
                (1.241, 0.206),
                (1.19, 0.163),
                (1.19, 0.023),
                (1.161, -0.007),
            ],
            violet,
            b=0.017,
            n=144,
        )
        disc("Mirror back", place(center, 0, -0.141), 1.383, 0.062, iris)
        for r, w, h, d, m in (
            (1.465, 0.107, 0.118, -0.111, brass),
            (1.471, 0.032, 0.046, -0.101, ink),
            (1.431, 0.051, 0.064, -0.033, steel),
            (1.404, 0.033, 0.024, 0.133, gold),
            (1.345, 0.027, 0.021, 0.207, silica),
            (1.128, 0.022, 0.014, 0.003, gold),
            (0.981, 0.011, 0.013, 0.003, silica),
        ):
            ring("Lip", place(center, 0, d), r, w, h, m)
        for j in range(3):
            angle = j * tau / 3

            def radial(r, h):
                return place(center + r * cos(angle), r * sin(angle), h)

            box("Keeper", radial(1.408, 0.035), (0.151, 0.193, 0.391), brass, 0.035, a + angle)
            screw(radial(1.403, 0.23), 0.04)
        box("Pull", place(4.156, 0, 0.008), (0.295, 0.607, 0.218), ink, 0.066, a)
        box("Gilt grip", place(4.207, 0, 0.029), (0.161, 0.639, 0.249), brass, 0.047, a)
        for k in range(-3, 4):
            box("Grip groove", place(4.203, k * 0.071, 0.152), (0.097, 0.021, 0.012), bronze, 0.005, a)
    return (3.6, -16, 8.91), 1.4


def studio(eye, height):
    assembly("Photography")
    target = Vector((0, 0, height))
    camera = add("Macro", bpy.data.cameras.new("Macro"), eye)
    camera.rotation_euler = (target - Vector(eye)).to_track_quat("-Z", "Y").to_euler()
    scene.camera = camera
    graph = bpy.context.evaluated_depsgraph_get()
    inv = camera.matrix_world.inverted()
    points = []
    for obj in scene.objects:
        if obj.type not in ("MESH", "CURVE"):
            continue
        part = obj.evaluated_get(graph)
        trans = inv @ part.matrix_world
        mesh = part.to_mesh()
        coords = np.empty((len(mesh.vertices), 3), dtype=np.float32)
        mesh.vertices.foreach_get("co", coords.ravel())
        v = coords @ np.array(trans.to_3x3()).T + np.array(trans.translation)
        points.append(v[:, :2] / -v[:, 2:])
        part.to_mesh_clear()
    points = np.concatenate(points)
    focal = min((752, 472) / np.ptp(points, axis=0))
    camera.data.lens = focal * camera.data.sensor_width / 800
    camera.data.shift_x, camera.data.shift_y = (points.max(0) + points.min(0)) * focal / 1600

    def panel(name, pos, w, h, energy, rgb):
        light = bpy.data.lights.new(name, "AREA")
        light.shape = "RECTANGLE"
        light.size = w
        light.size_y = h
        light.energy = energy
        light.color = rgb
        ob = add(name, light, pos)
        ob.rotation_euler = (Vector(pos) - target).to_track_quat("Z", "Y").to_euler()

    panel("Silk box", (-4, -4, 8), 5, 3, 730, (1, 0.857, 0.683))
    panel("North window", (2, 4.5, 6), 6, 1.8, 695, (0.516, 0.823, 1))
    panel("Glint", (6, -3, 3.7), 4, 0.77, 520, (0.67, 0.892, 1))
    panel("Copper rim", (-5, 2, 3.3), 4, 1, 490, (1, 0.405, 0.17))
    panel("Bounce", (0, -6, 1.3), 5, 1.4, 134, (0.54, 0.747, 1))


def decode(path):
    image = bpy.data.images.load(str(path))
    assert tuple(image.size) == (800, 520) and image.channels == 4
    rgba = np.empty((520, 800, 4), dtype=np.float32)
    image.pixels.foreach_get(rgba.ravel())
    return rgba[::-1]


def bake():
    bpy.ops.wm.save_as_mainfile(filepath=str(out / f"{subject}.blend"), compress=True)
    bpy.ops.render.render(write_still=True)
    webp = out / f"{subject}.webp"
    run(
        [
            "cwebp",
            "-quiet",
            "-q",
            "94",
            "-m",
            "6",
            "-alpha_q",
            "100",
            "-sharp_yuv",
            scene.render.filepath,
            "-o",
            str(webp),
        ],
        check=True,
    )
    alpha = decode(webp)[:, :, 3]
    np.testing.assert_array_equal(alpha, decode(scene.render.filepath)[:, :, 3])
    y, x = np.nonzero(alpha)
    margins = (x.min(), y.min(), 799 - x.max(), 519 - y.max())
    print(subject, webp.stat().st_size, "bytes, clear margins", *margins)
    assert min(margins) >= 20 and webp.stat().st_size < 170000


subjects = {
    "knowledge": knowledge,
    "delivery": delivery,
    "loom": loom,
    "costs": costs,
    "sessions": sessions,
}
studio(*subjects[subject]())
bake()
