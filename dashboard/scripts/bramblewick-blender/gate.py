"""Author the town gate that stands at every project's entrance.

blender -b --factory-startup --disable-autoexec --python-exit-code 1 -P gate.py -- OUTPUT

Original geometry, with no source library. All coordinates are the game's (x, height,
forward). The walker passes under the arch along z, through |x| < 1 and below 1.7.
Paint holds light and wear, except on the gallery, which keeps its own colours. The game tints each other part from the project's identity,
so every project shares these meshes.
"""
from hashlib import sha256
from math import cos, pi, sin, tau
from pathlib import Path
from random import Random
import sys

import bpy
from mathutils import Vector

sys.path.insert(0, str(Path(__file__).resolve().parent))
from porches import Carving

both = (-1, 1)
opening, spring = 1.0, 1.72
tower_x, tower_r, tower_top = 1.86, .8, 4.55


def pale(rng, low=.8, high=1.0):
    return f"{round(255 * rng.uniform(low, high)):02x}" * 3


def oak(rng, low, high):
    light = rng.uniform(low, high)
    return "".join(f"{round(c * light):02x}" for c in (0x7a, 0x44, 0x27))


class Part(Carving):
    """A carving whose faces carry a box-projected texture scale in metres."""

    def finish(self, name, material):
        mesh = bpy.data.meshes.new(name)
        mesh.from_pydata(self.points, [], self.faces)
        paint = mesh.color_attributes.new(name="Paint", type="BYTE_COLOR", domain="POINT")
        for vertex, color in zip(paint.data, self.paint):
            vertex.color_srgb = color
        uv = mesh.uv_layers.new(name="Weave")
        for face in mesh.polygons:
            axis = max(range(3), key=lambda i: abs(face.normal[i]))
            for loop in face.loop_indices:
                p = mesh.vertices[mesh.loops[loop].vertex_index].co
                uv.data[loop].uv = [(p.y, p.z), (p.x, p.z), (p.x, p.y)][axis]
        mesh.materials.append(material)
        mesh.update()
        obj = bpy.data.objects.new(name, mesh)
        bpy.context.collection.objects.link(obj)
        return obj

    def block(self, corners, color, inset=.022):
        """Eight corners, front four then back four. The front edges are dressed."""
        front, back = [Vector(p) for p in corners[:4]], [Vector(p) for p in corners[4:]]
        middle = sum(front, Vector()) / 4
        out = (middle - sum(back, Vector()) / 4).normalized() * inset
        face = [p + (middle - p).normalized() * inset * 1.4 + out for p in front]
        self.face(color, *face)
        for i in range(4):
            j = (i + 1) % 4
            self.face(color, front[i], front[j], face[j], face[i])
            self.face(color, back[i], back[j], front[j], front[i])


def ring(count, radius, y, turn=0):
    return [(radius * cos(turn + i * tau / count), y, -radius * sin(turn + i * tau / count)) for i in range(count)]


def drum(rng):
    """A round tower in coursed stone, battered at the foot, with a corbelled head."""
    trim, sides = Part(), 16
    courses, y = [], -.3
    while y < tower_top - .5:
        height = rng.uniform(.27, .35)
        courses.append((y, min(tower_top - .5, y + height)))
        y += height
    swell = lambda y: tower_r + .13 * max(0, 1 - y / .9) ** 2
    for row, (low, high) in enumerate(courses):
        turn = (row % 2) * pi / sides
        a, b = ring(sides, swell(low), low + .012, turn), ring(sides, swell(high), high - .012, turn)
        c, d = ring(sides, swell(low) - .09, low, turn), ring(sides, swell(high) - .09, high, turn)
        for i in range(sides):
            j = (i + 1) % sides
            trim.block([a[i], a[j], b[j], b[i], c[i], c[j], d[j], d[i]], pale(rng, .74, 1))
    trim.lathe(0, 0, [(-.3, tower_r - .06, "6f6a64"), (tower_top - .5, tower_r - .06, "6f6a64"),
                      (tower_top - .5, .92, "6f6a64"), (tower_top - .2, .92, "6f6a64")], sides)
    top = tower_top - .5
    for i in range(sides):
        a = i * tau / sides
        x, z = cos(a), sin(a)
        trim.beam((x * .74, top - .14, z * .74), (x * .93, top + .04, z * .93), .12, pale(rng, .8, .95), .16)
    trim.lathe(0, 0, [(top, .8, "d8d2c8"), (top + .03, .99, "f4eee2"), (top + .17, 1.01, "ffffff"),
                      (top + .2, .93, "d0c9bf"), (tower_top - .06, .93, "f0e9de"), (tower_top - .04, .99, "ffffff"),
                      (tower_top + .04, .99, "e8e1d6"), (tower_top + .05, .7, "c9c2b8")], sides)
    # A band of narrow loops keeps the drum from reading as a chimney.
    for a in (pi / 2 - .55, pi / 2 + .55, -pi / 2):
        out = Vector((cos(a), 0, sin(a)))
        for y in (2.35, 3.35):
            trim.beam(out * .8 + Vector((0, y - .27, 0)), out * .8 + Vector((0, y + .27, 0)), .26, "f4eee2", .09)
    return trim


def square(rng):
    """The square alternative, quoined at its corners."""
    trim, half = Part(), .74
    trim.beam((0, -.3, 0), (0, tower_top, 0), 2 * half - .12, "77716a")
    y, row = -.3, 0
    while y < tower_top - .3:
        height = min(.34, tower_top - .3 - y)
        for turn in range(4):
            a = turn * pi / 2
            right, out = Vector((cos(a), 0, -sin(a))), Vector((sin(a), 0, cos(a)))
            reach = half + (.1 if y < .35 else 0)
            cuts = [-1, -.42, .3, 1] if row % 2 else [-1, -.62, .1, .56, 1]
            for u, v in zip(cuts, cuts[1:]):
                def at(s, h, depth):
                    return right * s * reach + out * (reach - depth) + Vector((0, h, 0))
                p, q = u + .015, v - .015
                trim.block([at(p, y + .012, 0), at(q, y + .012, 0), at(q, y + height - .012, 0), at(p, y + height - .012, 0),
                            at(p, y, .1), at(q, y, .1), at(q, y + height, .1), at(p, y + height, .1)],
                           pale(rng, .9, 1) if u == -1 or v == 1 else pale(rng, .74, .92))
        y, row = y + height, row + 1
    for y, w, d, color in ((tower_top - .3, 1.78, .12, "ffffff"), (tower_top - .14, 1.66, .2, "e2dbd0"), (tower_top, 1.86, .1, "ffffff")):
        trim.beam((-w / 2, y, 0), (w / 2, y, 0), d, color, w)
    return trim


def battlement(rng):
    """Merlons for the towers of a gate that wears no roof."""
    trim = Part()
    trim.lathe(0, 0, [(-.04, .93, "d0c9bf"), (.3, .95, "f0e9de"), (.33, 1.02, "ffffff"), (.42, 1.02, "f4eee2"), (.43, .1, "a9a298")], 16)
    for i in range(8):
        a = i * tau / 8
        x, z = cos(a) * .82, sin(a) * .82
        trim.beam((x, .4, z), (x, .92, z), .36, pale(rng, .84, 1), .3)
        trim.beam((x, .92, z), (x, .99, z), .43, "ffffff", .37)
    return trim


def tiles(trim, rng, at, rows, count):
    """Scalloped courses. `at(turn, t)` gives the slope, where t runs from eave to ridge."""
    for row in range(rows):
        low, high = row / rows, (row + 1.35) / rows
        for i in range(count):
            u = (i + (row % 2) / 2) / count
            a, b = at(u, low), at(u + 1 / count, low)
            c, d = at(u + 1 / count, min(1, high)), at(u, min(1, high))
            lift = Vector((0, .035, 0))
            tip = (a + b) / 2 + (a + b - c - d).normalized() * .05
            color = pale(rng, .7, 1)
            trim.face(color, a + lift, tip + lift, b + lift, c, d)
            trim.face("8f8f8f", a, tip, tip + lift, a + lift)
            trim.face("8f8f8f", tip, b, b + lift, tip + lift)


def cone(rng):
    trim = Part()
    eave, height = 1.05, 2.75

    def at(u, t):
        # A slight bell at the eave. The witch's-hat line is what reads from the map.
        r = eave * (1 - t) ** 1.18
        return Vector((r * cos(u * tau), height * t, -r * sin(u * tau)))
    tiles(trim, rng, at, 11, 14)
    trim.lathe(0, 0, [(-.05, .9, "777777"), (-.02, 1.03, "777777"), (.03, 1.03, "999999")], 14)
    return trim


def hip(rng):
    trim = Part()
    eave, height = 1.05, 2.0
    corners = [(-1, 1), (1, 1), (1, -1), (-1, -1)]

    def at(u, t):
        side, along = int(u * 4 % 4), u * 4 % 1
        a, b = corners[side], corners[(side + 1) % 4]
        k = eave * (1 - t)
        return Vector(((a[0] + (b[0] - a[0]) * along) * k, height * t, (a[1] + (b[1] - a[1]) * along) * k))
    tiles(trim, rng, at, 9, 20)
    trim.beam((-1, -.02, 0), (1, -.02, 0), .07, "888888", 2)
    for x, z in corners:
        trim.beam((x * 1.03, .04, z * 1.03), (0, height, 0), .09, "e6e6e6")
    return trim


def arch(rng):
    """Voussoirs, spandrels and a string course. Nothing hangs below the springing."""
    trim, front = Part(), .72
    count, outer = 13, opening + .36
    for side in both:
        for i in range(count):
            a, b = pi * i / count + .008, pi * (i + 1) / count - .008
            key = i == count // 2
            rim, lip = outer + (.14 if key else 0), front + (.1 if key else .04)

            def at(angle, r, z):
                return (-r * cos(angle) * side, spring + r * sin(angle), z * side)
            trim.block([at(a, opening, lip), at(b, opening, lip), at(b, rim, lip), at(a, rim, lip),
                        at(a, opening, 0), at(b, opening, 0), at(b, rim, 0), at(a, rim, 0)],
                       "ffffff" if key else pale(rng, .84, 1))
        # Fill the spandrel in level courses, stepped back from the ring.
        y, row = spring, 0
        while y < 3.42:
            height = min(.29, 3.42 - y)
            hollow = max(0, outer ** 2 - (y + height * .5 - spring) ** 2) ** .5
            for flank in both:
                x, stop = max(0, hollow - .06), 1.42
                while x < stop - .05:
                    w = min(stop, x + rng.uniform(.3, .5))
                    points = [(x + .01, y + .01), (w - .01, y + .01), (w - .01, y + height - .01), (x + .01, y + height - .01)]
                    if flank * side < 0:
                        points = [points[1], points[0], points[3], points[2]]
                    trim.block([(flank * u, v, front * side) for u, v in points] + [(flank * u, v, 0) for u, v in points],
                               pale(rng, .72, .92))
                    x = w
            y, row = y + height, row + 1
        trim.beam((-1.4, 3.47, side * .74), (1.4, 3.47, side * .74), .13, "ffffff", .2)
    trim.beam((-1.4, 3.5, 0), (1.4, 3.5, 0), .1, "bdb6ac", 1.5)
    return trim


def gallery(rng):
    """The watch room over the arch, jettied forward on carved joists. Its plaster and timber
    are one mesh in their own colours, because every separate part costs a draw at each gate."""
    timber, glass = Part(), Part()
    low, high, depth = 3.56, 4.86, .82
    timber.beam((-1.3, (low + high) / 2, 0), (1.3, (low + high) / 2, 0), high - low, "fbe7bd", 2 * depth - .06)
    for side in both:
        z = side * depth
        for i in range(7):
            x = -1.2 + i * .4
            timber.beam((x, low - .04, side * .6), (x, low - .04, side * 1.0), .1, oak(rng, .75, 1))
        for y, w in ((low + .05, .14), (low + .52, .08), (high - .06, .15)):
            timber.beam((-1.38, y, z), (1.38, y, z), w, oak(rng, .8, 1), .13)
        for i in range(4):
            x = -1.32 + i * .88
            timber.beam((x, low, z), (x, high, z), .11, oak(rng, .8, 1), .12)
        for i in range(3):
            x = -.88 + i * .88
            for lean in both:
                timber.beam((x - lean * .36, low + .1, z), (x + lean * .02, low + .48, z), .06, oak(rng, .7, .95), .1)
            # Lit casements, arched so they rhyme with the gate below.
            top = [(x + .25 * cos(j * pi / 6), high - .47 + .23 * sin(j * pi / 6)) for j in range(7)]
            outline = [(x - .25, low + .58), (x + .25, low + .58), *top]
            points = [(u, v, z + side * .012) for u, v in outline]
            glass.face("ffffff", *(points if side > 0 else reversed(points)))
            timber.beam((x, low + .56, z + side * .02), (x, high - .22, z + side * .02), .03, "7a4427")
            timber.beam((x - .25, low + .84, z + side * .02), (x + .25, low + .84, z + side * .02), .03, "7a4427")
    return timber, glass


def gable(rng):
    """The gallery's roof, ridge along the road's side so its slope faces the walker."""
    trim = Part()
    eave, ridge, reach, half = 4.8, 5.95, 1.2, 1.46
    for side in both:
        rows, count = 7, 12
        for row in range(rows):
            for i in range(count):
                w = 2 * half / count
                x = -half + (i + (row % 2) * .5 - .25) * w
                a, b = max(-half, x), min(half, x + w)
                if b - a < .04:
                    continue
                def at(u, t):
                    t = min(1, t)
                    return Vector((u, eave + (ridge - eave) * t, side * reach * (1 - t)))
                lift = Vector((0, .035, side * .02))
                low, high = row / rows, (row + 1.35) / rows
                tip = (at(a, low) + at(b, low)) / 2 + (at(a, low) - at(a, high)).normalized() * .05
                loop = [at(a, low) + lift, tip + lift, at(b, low) + lift, at(b, high), at(a, high)]
                trim.face(pale(rng, .7, 1), *(loop if side > 0 else reversed(loop)))
        for x in both:
            trim.beam((x * half, eave - .03, side * reach), (x * half, ridge, 0), .1, "dddddd", .12)
    # A solid core closes the eaves. A walker looks up at them from below.
    def core(x, side):
        return (x, eave - .02, side * (reach - .03)), (x, ridge - .05, 0)
    for side in both:
        (a, d), (b, c) = core(-half, side), core(half, side)
        loop = [a, b, c, d]
        trim.face("8a8a8a", *(loop if side > 0 else reversed(loop)))
        end = [core(side * half, 1)[0], core(side * half, -1)[0], core(side * half, 1)[1]]
        trim.face("c8c8c8", *(end if side > 0 else reversed(end)))
    trim.beam((-half, eave - .05, 0), (half, eave - .05, 0), .07, "777777", 2 * reach - .08)
    trim.beam((-half - .05, ridge + .03, 0), (half + .05, ridge + .03, 0), .13, "ffffff")
    return trim


def fittings(rng):
    """Bronze: finials, lantern cages, banner arms and the raised portcullis."""
    trim, glow = Part(), Part()
    for side in both:
        x = side * .84
        # Lanterns hang under the string course, above the walker's head room.
        for z in both:
            trim.beam((x, 2.98, z * .8), (x, 2.98, z * 1.2), .035, "ffffff")
            trim.lathe(x, z * 1.16, [(2.93, .012, "ffffff"), (2.9, .13, "ffffff"), (2.83, .15, "dddddd"), (2.8, .1, "bbbbbb")], 6)
            trim.lathe(x, z * 1.16, [(2.5, .02, "cccccc"), (2.53, .1, "ffffff"), (2.56, .11, "ffffff")], 6)
            glow.lathe(x, z * 1.16, [(2.56, .075, "ffffff"), (2.68, .1, "ffffff"), (2.8, .09, "ffffff")], 6)
        for z in both:
            trim.beam((side * 1.55, 3.18, z * 1.02), (side * 2.24, 3.18, z * 1.02), .045, "ffffff")
            for end in (1.52, 2.27):
                trim.lathe(side * end, z * 1.02, [(3.13, .01, "ffffff"), (3.18, .055, "ffffff"), (3.23, .01, "ffffff")], 6)
    for i in range(7):
        x = -.78 + i * .26
        top, low = spring + (opening ** 2 - x ** 2) ** .5, 2.28 + (.09 if i % 2 else 0)
        if top - low > .08:
            trim.beam((x, low + .1, 0), (x, top, 0), .05, "7f7f86")
            trim.beam((x, low, 0), (x, low + .1, 0), .03, "b0b0b8")
    trim.beam((-.8, 2.52, 0), (.8, 2.52, 0), .045, "7f7f86")
    return trim, glow


def finial():
    trim = Part()
    trim.lathe(0, 0, [(-.16, .1, "cccccc"), (0, .07, "ffffff"), (.08, .13, "ffffff"), (.18, .11, "ffffff"),
                      (.24, .035, "dddddd"), (1.02, .018, "ffffff"), (1.06, .05, "ffffff"), (1.13, .01, "ffffff")], 8)
    return trim


def pennant():
    """A streaming tower flag. Local x runs away from the staff."""
    trim, steps = Part(), 7
    def at(i, edge):
        t = i / steps
        return (.03 + t * .92, .2 * edge * (1 - t * .82) - .05 * sin(t * 3), .07 * sin(t * 6.4))
    for i in range(steps):
        for order in both:
            loop = [at(i, -1), at(i + 1, -1), at(i + 1, 1), at(i, 1)]
            trim.face("ffffff" if i % 2 else "d8d8d8", *(loop if order > 0 else reversed(loop)))
    return trim


def cheeks(rng):
    """The piers on one side of the passage. The game walks by each part's bounds, so a part
    that spanned both sides would close the arch."""
    trim = Part()
    for z in both:
        trim.beam((1.05, .1, z * .62), (1.05, 1.74, z * .62), .16, pale(rng, .85, 1), .3)
        trim.beam((1.05, 1.66, z * .62), (1.05, 1.78, z * .62), .22, "ffffff", .36)
    return trim


def leaf(rng):
    """One open door leaf, folded flat against the passage."""
    timber = Part()
    for i in range(5):
        z = -.42 + i * .21
        timber.beam((0, .06, z), (0, 1.62 + .1 * sin((i + .5) * pi / 5), z), .05, pale(rng, .72, 1), .2)
    for y in (.4, 1.3):
        timber.beam((.0, y, -.52), (.0, y, .52), .09, "8c8c8c", .08)
    return timber


def build(destination):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    rng = Random(31218)
    material = bpy.data.materials.new("Tinted in the game")
    timber, glass = gallery(rng)
    metal, glow = fittings(rng)
    parts = {
        "drum": drum(rng), "square": square(rng), "battlement": battlement(rng), "cone": cone(rng), "hip": hip(rng),
        "arch": arch(rng), "cheeks": cheeks(rng), "timber": timber, "glass": glass, "gable": gable(rng),
        "metal": metal, "glow": glow, "finial": finial(), "pennant": pennant(), "leaf": leaf(rng),
    }
    for name, part in parts.items():
        part.finish(name, material)
    destination.mkdir(parents=True, exist_ok=True)
    glb = destination / "gate.glb"
    bpy.ops.wm.save_as_mainfile(filepath=str(destination / "gate.blend"))
    bpy.ops.export_scene.gltf(filepath=str(glb), export_format="GLB", export_animations=False,
                              export_vertex_color="ACTIVE", export_yup=True, export_materials="EXPORT")
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=str(glb))
    found = {obj.name: obj for obj in bpy.data.objects if obj.type == "MESH"}
    assert set(found) == set(parts), sorted(found)
    for name, obj in found.items():
        assert obj.data.color_attributes and obj.data.uv_layers, name
        low = min(v.co.z for v in obj.data.vertices)
        # Head room: a part that spans the passage must clear the walker's camera.
        if name in ("arch", "timber", "glass", "gable", "metal", "glow"):
            assert low >= 1.7, (name, low)
        # Lots stand 5.9 apart. A tower 1.86 off the middle must keep its roof on its own lot.
        assert name not in ("drum", "square", "battlement", "cone", "hip") or max(abs(v.co.x) for v in obj.data.vertices) < 1.09, name
        side = min(abs(v.co.x) for v in obj.data.vertices)
        assert name != "cheeks" or side >= .9, (name, side)
        print(name, sum(len(p.vertices) - 2 for p in obj.data.polygons), "triangles")
    print("gate.glb", sha256(glb.read_bytes()).hexdigest())


if __name__ == "__main__":
    build(Path(sys.argv[sys.argv.index("--") + 1]).resolve())
