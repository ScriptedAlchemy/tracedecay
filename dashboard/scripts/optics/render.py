"""Create the dashboard's optical parts and render a straight-alpha sprite sheet."""

from math import cos, pi, radians, sin, tau
from pathlib import Path
from subprocess import run
import sys

import bpy
from mathutils import Vector
import numpy as np


out = Path(sys.argv[sys.argv.index("--") + 1]).resolve()
out.mkdir(exist_ok=True, parents=True)
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.context.preferences.filepaths.save_version = 0
scene = bpy.context.scene
scene.render.engine = "CYCLES"
scene.cycles.device = "CPU"
scene.cycles.samples = 48
scene.cycles.use_denoising = True
scene.cycles.seed = 83
scene.cycles.max_bounces = 12
scene.cycles.transmission_bounces = 10
scene.cycles.sample_clamp_indirect = 8
scene.render.film_transparent = True
scene.render.resolution_x = scene.render.resolution_y = 1536
scene.render.image_settings.color_mode = "RGBA"
scene.render.image_settings.file_format = "PNG"
scene.view_settings.look = "AgX - Medium High Contrast"
scene.render.filepath = str(out / "optics.png")
scene.world = bpy.data.worlds.new("Midnight studio")
scene.world.color = (0.044, 0.068, 0.104)


def material(name, rgb, metal=0, rough=0.25, glow=0, transmission=0, grain=0, patina=None):
    m = bpy.data.materials.new(name)
    t = m.node_tree
    p = t.nodes["Principled BSDF"].inputs
    p["Base Color"].default_value = (*rgb, 1)
    p["Metallic"].default_value = metal
    p["Roughness"].default_value = rough
    p["Emission Color"].default_value = (*rgb, 1)
    p["Emission Strength"].default_value = glow
    p["Transmission Weight"].default_value = transmission
    if grain:

        def node(kind, x, y):
            n = t.nodes.new("ShaderNode" + kind)
            n.location = (x, y)
            return n

        coords = node("TexCoord", -1120, 0)
        noise = node("TexNoise", -890, 0)
        noise.inputs["Scale"].default_value = grain
        noise.inputs["Detail"].default_value = 4
        t.links.new(coords.outputs["Object"], noise.inputs[0])
        wear = node("ValToRGB", -600, 290)
        for stop, value, color in zip(
            wear.color_ramp.elements, (0.28, 0.68), (patina or [c * 0.78 for c in rgb], rgb)
        ):
            stop.position = value
            stop.color = (*color, 1)
        t.links.new(noise.outputs[0], wear.inputs[0])
        t.links.new(wear.outputs[0], p["Base Color"])
        texture = node("MapRange", -580, 10)
        texture.inputs["To Min"].default_value = rough - 0.09
        texture.inputs["To Max"].default_value = rough + 0.09
        t.links.new(noise.outputs[0], texture.inputs[0])
        t.links.new(texture.outputs[0], p["Roughness"])
        bump = node("Bump", -340, -300)
        bump.inputs["Strength"].default_value = 0.088
        bump.inputs["Distance"].default_value = 0.002
        t.links.new(noise.outputs[0], bump.inputs["Height"])
        t.links.new(bump.outputs[0], p["Normal"])
    return m


brass = material("Honey brass", (0.96, 0.52, 0.162), 0.92, 0.228, grain=162)
gold = material("Polished gold", (1, 0.682, 0.26), 0.95, 0.155)
bronze = material(
    "Verdigris in bronze", (0.72, 0.285, 0.066), 0.84, 0.317, grain=7, patina=(0.028, 0.116, 0.103)
)
copper = material("Lacquered copper", (0.93, 0.244, 0.073), 0.84, 0.216, grain=115)
silver = material("Palladium", (0.725, 0.85, 0.97), 0.95, 0.202, grain=128)
steel = material("Blued steel", (0.171, 0.268, 0.353), 0.91, 0.29, grain=112)
black = material("Blue-black enamel", (0.012, 0.026, 0.039), 0.54, 0.223, grain=160)
rubber = material("Gasket", (0.003, 0.006, 0.011), 0.12, 0.46)
ivory = material("Bone index", (1, 0.823, 0.485), 0.18, 0.27, 0.65)
aqua = material("Turquoise", (0.003, 0.91, 0.798), 0.26, 0.21, 1.49)
glass = material("Achromat", (0.18, 0.962, 0.886), rough=0.033, transmission=1)
prism = material("Dichroic silica", (0.69, 0.89, 1), rough=0.018, transmission=1)
amethyst = material("Amethyst", (0.577, 0.161, 0.972), rough=0.032, transmission=1)


def optical_coating(m, colors, strength):
    """A graded reflection across cut faces, sampled in local coordinates."""
    t = m.node_tree
    p = t.nodes["Principled BSDF"].inputs
    p["Thin Film Thickness"].default_value = 510
    p["Thin Film IOR"].default_value = 1.87
    coord = t.nodes.new("ShaderNodeTexCoord")
    coord.location = (-940, 0)
    dot = t.nodes.new("ShaderNodeVectorMath")
    dot.operation = "DOT_PRODUCT"
    dot.inputs[1].default_value = (1.05, -0.265, 0.12)
    dot.location = (-710, 0)
    t.links.new(coord.outputs["Generated"], dot.inputs[0])
    ramp = t.nodes.new("ShaderNodeValToRGB")
    ramp.location = (-460, 0)
    stops = ramp.color_ramp.elements
    stops.remove(stops[1])
    for i, rgb in enumerate(colors):
        stop = stops.new(i / (len(colors) - 1)) if i else stops[0]
        stop.color = (*rgb, 1)
    t.links.new(dot.outputs["Value"], ramp.inputs[0])
    t.links.new(ramp.outputs[0], p["Emission Color"])
    p["Emission Strength"].default_value = strength
    absorption = t.nodes.new("ShaderNodeVolumeAbsorption")
    absorption.location = (-215, -450)
    absorption.inputs["Color"].default_value = p["Base Color"].default_value
    absorption.inputs["Density"].default_value = 2.2
    t.links.new(absorption.outputs[0], t.nodes["Material Output"].inputs["Volume"])


optical_coating(
    prism,
    [
        (0.005, 0.04, 0.258),
        (0.004, 0.753, 0.695),
        (0.002, 0.248, 0.6),
        (0.007, 0.006, 0.056),
        (0.491, 0.082, 0.814),
        (1, 0.45, 0.147),
    ],
    0.39,
)
optical_coating(
    amethyst,
    [
        (0.04, 0.003, 0.085),
        (0.73, 0.146, 0.96),
        (0.053, 0.005, 0.456),
        (0.523, 0.328, 0.976),
        (0.046, 0.006, 0.29),
    ],
    0.188,
)


def item(name, data=None):
    obj = bpy.data.objects.new(name, data)
    group.objects.link(obj)
    return obj


def mesh(name, verts, faces, mat, bevel=0, smooth=False):
    data = bpy.data.meshes.new(name)
    data.from_pydata(verts, [], faces)
    data.materials.append(mat)
    data.update()
    obj = item(name, data)
    obj.parent = pivot
    if smooth or bevel:
        for poly in data.polygons:
            poly.use_smooth = True
    if bevel:
        mod = obj.modifiers.new("Machined edges", "BEVEL")
        mod.width = bevel
        mod.segments = 4
        mod.harden_normals = True
        obj.modifiers.new("Face normals", "WEIGHTED_NORMAL")
    return obj


def polar(r, a, z):
    return (r * cos(a), r * sin(a), z)


def angles(n):
    return (i * tau / n for i in range(n))


def lathe(name, profile, mat, bevel=0, n=160, tooth=None, capped=False):
    """Closed section, wound from the bottom outside edge up to the crown."""
    verts = []
    faces = []
    k = len(profile)
    for i, a in enumerate(angles(n)):
        for j, (r, z) in enumerate(profile):
            if tooth and r == profile[0][0]:
                r += tooth[i % len(tooth)]
            verts.append(polar(r, a, z))
            left = i * k
            right = ((i + 1) % n) * k
            if capped and j == k - 1:
                continue
            step = (j + 1) % k
            faces.append((left + j, right + j, right + step, left + step))
    if capped:
        faces.append(tuple(reversed(range(0, n * k, k))))
        faces.append(tuple(range(k - 1, n * k, k)))
    obj = mesh(name, verts, faces, mat, bevel, True)
    if capped and not bevel:
        obj.data.polygons[-2].use_smooth = False
    return obj


def ring(name, r, inner, z, height, mat, bevel=0.008, **opts):
    section = [(r, z), (r, z + height)]
    if inner:
        section.extend([(inner, z + height), (inner, z)])
    return lathe(name, section, mat, bevel, capped=not inner, **opts)


def tube(name, r, section, z, mat):
    return lathe(name, [(r + section * cos(a), z + section * sin(a)) for a in angles(12)], mat)


def solid(name, polygon, z, h, mat, bevel):
    k = len(polygon)
    faces = [tuple(reversed(range(k))), tuple(range(k, 2 * k))]
    for i in range(k):
        j = (i + 1) % k
        faces.append((i, j, j + k, i + k))
    return mesh(name, [(x, y, v) for v in (z, z + h) for x, y in polygon], faces, mat, bevel)


def bar(name, a, r, width, length, z, h, mat, bevel=0.002):
    x, y = length / 2, width / 2
    obj = solid(name, [(-x, -y), (x, -y), (x, y), (-x, y)], 0, h, mat, bevel)
    obj.location = polar(r, a, z)
    obj.rotation_euler.z = a
    return obj


def ticks(n, radius, z, mat, major, minor, thickness):
    for i, a in enumerate(angles(n)):
        length = minor if i % 5 else major
        bar("Scribed division", a, radius - length / 2, thickness, length, z, 0.004, mat, 0.0008)


def screw(a, r, z):
    xyz = polar(r, a, z)
    ring("Countersink", 0.054, 0.033, -0.013, 0.018, rubber, 0.004, n=48).location = xyz
    ring("Slot head", 0.043, 0, 0, 0.022, silver, 0.007, n=48).location = xyz
    bar("Driver slot", a * 2.3 + 0.4, 0, 0.011, 0.073, 0, 0.003, black).location = (*xyz[:2], z + 0.021)


def lens():
    ring("Barrel", 0.94, 0.61, -0.2, 0.33, black, 0.04)
    ring("Lock", 0.945, 0.854, -0.085, 0.16, steel, 0.007, n=360, tooth=[0, 0.017, 0.017, 0])
    ring("Objective bezel", 0.91, 0.697, 0.06, 0.112, brass, 0.019)
    tube("Lip", 0.891, 0.012, 0.166, gold)
    ring("Chapter", 0.858, 0.762, 0.165, 0.012, black, 0.004)
    ticks(120, 0.852, 0.177, gold, 0.083, 0.04, 0.009)
    ring("Retainer", 0.726, 0.67, 0.13, 0.081, steel, 0.012)
    tube("Wire", 0.677, 0.009, 0.207, gold)
    for a in angles(6):
        bar("Mount", a, 0.82, 0.157, 0.251, 0.149, 0.063, brass, 0.022)
        screw(a, 0.821, 0.212)
    ring("Iris bed", 0.68, 0, -0.26, 0.084, black, 0.008)
    for a in angles(20):
        bar("Iris leaf", a, 0.445, 0.104, 0.394, -0.17, 0.021, steel).rotation_euler.z += 0.47
    for r, z, mat in [
        (0.616, 0.072, aqua),
        (0.561, -0.101, brass),
        (0.343, -0.086, steel),
        (0.301, -0.091, aqua),
        (0.254, -0.101, silver),
    ]:
        tube("Optical baffle", r, 0.012, z, mat)
    ring("Pupil", 0.222, 0, -0.149, 0.052, aqua, 0.018)
    tube("Aperture", 0.188, 0.003, -0.098, steel)
    tube("Gilt iris trim", 0.435, 0.005, -0.128, brass)
    profile = [(0.645, 0.122), (0.673, 0.14), (0.673, 0.2)]
    profile += [(0.673 * cos(a * pi / 80), 0.2 + 0.236 * sin(a * pi / 80)) for a in range(1, 40)]
    lathe("Convex crown", profile, glass, capped=True)


def stud():
    ring("Seat", 0.96, 0, -0.18, 0.193, bronze, 0.045)
    ring("Rim shadow", 0.879, 0.67, -0.012, 0.114, black, 0.021)
    tube("Gilt wire", 0.888, 0.028, 0.053, gold)
    lathe(
        "Domed pin",
        [
            (0.817, 0.04),
            (0.817, 0.194),
            (0.77, 0.257),
            (0.685, 0.306),
            (0.56, 0.357),
            (0.4, 0.397),
            (0.21, 0.423),
            (0.045, 0.433),
        ],
        brass,
        capped=True,
    )
    tube("Rolled arris", 0.786, 0.013, 0.234, gold)
    tube("Incised rim", 0.699, 0.007, 0.299, bronze)


def reel():
    ring("Bobbin", 0.528, 0.146, -0.645, 1.29, black, 0.021)
    for base in (-0.75, 0.59):
        ring("Cheek", 0.736, 0.157, base, 0.16, brass, 0.036)
        ring("Edge binding", 0.74, 0.70, base + 0.047, 0.062, steel, 0.006)
        tube("Wire bead", 0.737, 0.01, base + 0.077, gold)
        ring("Bearing", 0.318, 0.133, base - 0.042, 0.244, steel, 0.025)
        ring("Bushing", 0.225, 0.122, base - 0.061, 0.282, brass, 0.012)
        for z in (base, base + 0.16):
            tube("Spun flange", 0.631, 0.012, z, gold)
            tube("Tooling line", 0.58, 0.006, z, bronze)
    for i in range(32):
        turn = tube("Enamel wire", 0.587, 0.019, 0, copper)
        turn.location.z = -0.567 + i * 0.0366
        turn.rotation_euler.x = radians(0.6)
    for tilt, offset in [(0.16, -0.42), (-0.22, -0.14), (-0.22, -0.094), (0.20, 0.245)]:
        turn = tube("Cross winding", 0.624, 0.0185, 0, copper)
        turn.location.z = offset
        turn.rotation_euler.y = tilt


def cut(name, layers, mat):
    n = len(layers[0])
    verts = [p for layer in layers for p in layer]
    faces = [tuple(reversed(range(n))), tuple(range(len(verts) - n, len(verts)))]
    for i in range(len(layers) - 1):
        for j in range(n):
            a = i * n + j
            b = i * n + (j + 1) % n
            faces.extend([(a, b, b + n), (b + n, a + n, a)])
    return mesh(name, verts, faces, mat)


def triangle():
    layers = []
    for r, z in [
        (0.68, -0.47),
        (0.96, -0.391),
        (1.03, -0.338),
        (1.03, 0.114),
        (0.978, 0.164),
        (0.757, 0.28),
        (0.70, 0.309),
    ]:
        layers.append([polar(r, a + pi / 2 + d, z) for a in angles(3) for d in (-0.036, 0.036)])
    cut("Crown prism", layers, prism)


def gear():
    ring(
        "Sixteen teeth",
        0.8,
        0.658,
        -0.104,
        0.204,
        bronze,
        0.014,
        n=128,
        tooth=[0, 0, 0.044, 0.169, 0.169, 0.169, 0.044, 0],
    )
    for a in angles(6):
        bar("Spoke", a, 0.448, 0.137, 0.518, -0.082, 0.154, bronze, 0.023)
        bar("Spoke rib", a, 0.454, 0.033, 0.481, 0.066, 0.023, brass, 0.009)
    for r in (0.676, 0.775):
        tube("Turned edge", r, 0.008, 0.101, brass)
    ring("Hub", 0.288, 0.154, -0.134, 0.279, bronze, 0.024)
    ring("Bearing", 0.225, 0.121, -0.163, 0.334, steel, 0.018)
    ring("Gilt collar", 0.194, 0.13, 0.161, 0.018, brass, 0.005)
    for a in angles(6):
        screw(a, 0.726, 0.101)


def disc():
    ring("Platter", 0.966, 0.112, -0.086, 0.136, steel, 0.017)
    tube("Silver edge", 0.95, 0.009, 0.049, silver)
    profile = [(0.93, 0.044), (0.93, 0.061)]
    for i in range(76):
        r = 0.926 - i * 0.0074
        profile.extend([(r, 0.065), (r - 0.0036, 0.0635)])
    vinyl = material("Black rhodium", (0.071, 0.102, 0.146), 0.963, 0.211)
    grooves = lathe("Cut grooves", profile + [(0.36, 0.063), (0.36, 0.044)], vinyl, n=360)
    for face in grooves.data.polygons:
        face.use_smooth = False
    for r in (0.912, 0.886, 0.759, 0.743, 0.621, 0.522, 0.509, 0.412, 0.4):
        tube("Runout", r, 0.0018, 0.065, silver)
    ring("Centre plate", 0.362, 0.095, 0.05, 0.03, silver, 0.008)
    ring("Label", 0.318, 0.138, 0.08, 0.006, steel, 0.002)
    ticks(80, 0.301, 0.086, silver, 0.079, 0.023, 0.007)
    ring("Spindle", 0.176, 0.059, -0.09, 0.207, brass, 0.012)
    tube("Eye", 0.078, 0.006, 0.119, gold)


def socket():
    ring("Flange", 0.97, 0.664, -0.191, 0.276, black, 0.033)
    ring("Recess", 0.874, 0.631, 0.004, 0.096, steel, 0.021)
    tube("Outer arris", 0.929, 0.011, 0.084, silver)
    ring("Isolation", 0.815, 0.691, 0.095, 0.013, black, 0.003)
    tube("Contact", 0.692, 0.009, 0.1, brass)
    ring("Bore", 0.663, 0.572, -0.368, 0.432, rubber, 0.022)
    ring("Sleeve", 0.583, 0.534, -0.327, 0.302, steel, 0.012)
    ring("Light trap", 0.593, 0, -0.415, 0.129, rubber)
    for a in angles(4):
        bar("Bayonet", a, 0.757, 0.174, 0.205, 0.088, 0.04, black, 0.011)
        screw(a, 0.764, 0.126)


def knob():
    ring("Foot", 0.96, 0.12, -0.215, 0.135, black, 0.029)
    ring("Heel", 0.953, 0.58, -0.144, 0.043, brass, 0.011)
    ring("Fluting", 0.84, 0.686, -0.077, 0.303, brass, 0.008, n=320, tooth=[0, 0.068, 0.068, 0])
    ring("Shoulder", 0.828, 0.599, 0.12, 0.158, brass, 0.036)
    tube("Shoulder wire", 0.762, 0.015, 0.278, gold)
    ring("Enamel", 0.706, 0, 0.163, 0.133, black, 0.019)
    lathe(
        "Cap",
        [(0.489, 0.258), (0.489, 0.302), (0.471, 0.324), (0.423, 0.331), (0.077, 0.362)],
        brass,
        capped=True,
    )
    tube("Spun rim", 0.429, 0.007, 0.328, gold)
    ticks(60, 0.68, 0.296, brass, 0.122, 0.055, 0.016)
    bar("Index bed", pi / 2, 0.537, 0.129, 0.569, 0.297, 0.048, black, 0.017)
    bar("Index", pi / 2, 0.537, 0.077, 0.528, 0.341, 0.014, ivory, 0.006)


def crystal():
    layers = []
    for radius, z, offset in [
        (0.035, -1.19, 0.12),
        (0.425, -0.749, 0.21),
        (0.63, -0.313, 0),
        (0.53, 0.338, 0.335),
        (0.452, 0.711, 0.357),
        (0.019, 1.169, 0.33),
    ]:
        layers.append(
            [
                polar(radius * (1 + 0.11 * sin(3 * a)), a + offset + 0.194, z + 0.36 * sin(2 * a) * radius)
                for a in angles(6)
            ]
        )
    cut("Terminated quartz", layers, amethyst)


# Fit evaluated bevels as well as the mesh. Leave 21 transparent pixels on each side.
for i, (name, build, tilt, turn) in enumerate(
    [
        ("Lens", lens, 10, 0),
        ("Stud", stud, 12, 0),
        ("Reel", reel, 68, 64),
        ("Prism", triangle, 24, -12),
        ("Gear", gear, 12, 12),
        ("Disc", disc, 12, 0),
        ("Socket", socket, 10, 0),
        ("Knob", knob, 16, 0),
        ("Crystal", crystal, -58, -26),
    ]
):
    group = bpy.data.collections.new(name)
    scene.collection.children.link(group)
    pivot = item(name)
    pivot.rotation_euler = (radians(tilt), 0, radians(turn))
    build()
    graph = bpy.context.evaluated_depsgraph_get()
    points = []
    for part in group.objects:
        if part.type == "MESH":
            obj = part.evaluated_get(graph)
            points.extend([obj.matrix_world @ v.co for v in obj.data.vertices])
    coords = np.array(points)[:, :2]
    scale = 1.826 / np.ptp(coords, axis=0).max()
    center = (coords.max(axis=0) + coords.min(axis=0)) * scale / 2
    pivot.scale = (scale,) * 3
    pivot.location = (2 * (i % 3 - 1) - center[0], 2 * (1 - i // 3) - center[1], 0)


group = bpy.data.collections.new("Studio")
scene.collection.children.link(group)
camera = item("Atlas", bpy.data.cameras.new("Atlas"))
camera.data.type = "ORTHO"
camera.data.ortho_scale = 6
camera.location.z = 10
scene.camera = camera


def panel(name, xyz, width, height, watts, color):
    lamp = bpy.data.lights.new(name, "AREA")
    lamp.shape = "RECTANGLE"
    lamp.size = width
    lamp.size_y = height
    lamp.energy = watts
    lamp.color = color
    obj = item(name, lamp)
    obj.location = xyz
    obj.rotation_euler = Vector(xyz).to_track_quat("Z", "Y").to_euler()


panel("Softbox", (-6, 4, 8), 7, 2, 980, (1, 0.878, 0.714))
panel("Cool strip", (6, 2, 4), 7, 1.1, 880, (0.51, 0.818, 1))
panel("Amber kick", (-3, -6, 2), 6, 1, 510, (1, 0.535, 0.231))
panel("Ceiling", (1, 3, 10), 5, 1, 245, (0.68, 0.864, 1))
panel("Strip", (7, -5, 6), 4, 0.44, 316, (0.882, 0.963, 1))
panel("Backlight", (1, 4, -5), 8, 0.74, 182, (0.346, 0.748, 1))
bpy.ops.wm.save_as_mainfile(filepath=str(out / "optics.blend"))
bpy.ops.render.render(write_still=True)
run(
    ["cwebp", "-q", "94", "-alpha_q", "100", "-sharp_yuv", "-m", "6", scene.render.filepath, "-o", str(out / "optics.webp")],
    check=True,
)


def rgba(path):
    image = bpy.data.images.load(str(path))
    assert tuple(image.size) == (1536, 1536) and image.channels == 4
    pixels = np.empty(1536 * 1536 * 4, dtype=np.float32)
    image.pixels.foreach_get(pixels)
    return pixels.reshape(1536, 1536, 4)[::-1]


decoded = rgba(out / "optics.webp")
np.testing.assert_array_equal(decoded[:, :, 3], rgba(scene.render.filepath)[:, :, 3])
for i in range(9):
    y, x = divmod(i, 3)
    alpha = decoded[y * 512 : (y + 1) * 512, x * 512 : (x + 1) * 512, 3]
    rows, cols = np.nonzero(alpha)
    margins = [int(v) for v in (cols.min(), rows.min(), 511 - cols.max(), 511 - rows.max())]
    print(f"Cell {i + 1} transparent margins {margins}")
    assert min(margins) >= 21 and min(margins) <= 23
