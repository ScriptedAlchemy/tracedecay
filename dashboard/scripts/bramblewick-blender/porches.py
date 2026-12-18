"""Fit original Bramblewick joinery and planting to the six Blender street shells."""
from hashlib import sha256
from math import cos, pi, sin, tau
from pathlib import Path
from random import Random
import sys

import bmesh
import bpy
from mathutils import Vector

oak, chestnut, shadow = "a7592d", "703522", "422133"
brass, gold, light = "c77727", "ffc75c", "fff3a1"
indigo, blue, sky = "19234c", "21518a", "4495ad"
sides = (-1, 1)


class Carving:
    """Build in street coordinates, with the front looking down Blender's -Y."""

    def __init__(self):
        self.points, self.faces, self.paint = [], [], []

    def face(self, color, *points):
        start = len(self.points)
        self.faces.append(tuple(range(start, start + len(points))))
        self.points.extend((x, -z, y) for x, y, z in points)
        self.paint.extend([tuple(c / 255 for c in bytes.fromhex(color)) + (1,)] * len(points))

    def mesh(self, name):
        mesh = bpy.data.meshes.new(name)
        mesh.from_pydata(self.points, [], self.faces)
        paint = mesh.color_attributes.new(name="Paint", type="BYTE_COLOR", domain="POINT")
        for vertex, color in zip(paint.data, self.paint):
            vertex.color_srgb = color
        mesh.materials.append(bpy.data.materials["Enamel"])
        mesh.update()
        return mesh

    def beam(self, start, end, width, color, depth=None):
        a, b = Vector(start), Vector(end)
        axis = (b - a).normalized()
        across = axis.cross(Vector((0, 0, 1) if abs(axis.z) < .99 else (0, 1, 0)))
        across.normalize()
        back = axis.cross(across) * ((depth or width) / 2)
        across *= width / 2
        profile = [across + back, back - across, -across - back, across - back]
        self.face(color, *(a + p for p in reversed(profile)))
        self.face(color, *(b + p for p in profile))
        for i, p in enumerate(profile):
            q = profile[i - 1]
            self.face(color, a + q, a + p, b + p, b + q)

    def lathe(self, x, z, rings, count=8):
        previous = None
        for height, radius, color in rings:
            ring = [(x + radius*cos(i*tau/count), height, z + radius*sin(i*tau/count))
                    for i in range(count)]
            if previous:
                for i, p in enumerate(ring):
                    self.face(color, previous[i-1], ring[i-1], p, previous[i])
            previous = ring
        self.face(color, *reversed(ring))

    def compass(self, x, y, z, radius):
        for i in range(8):
            a = i*pi/4
            r = radius * (.62 if i % 2 else 1)
            tip = (x + cos(a)*r, y + sin(a)*r, z)
            for side, color in zip(sides, (brass, light)):
                b = a + side*pi/8
                inner = (x + cos(b)*radius*.28, y + sin(b)*radius*.28, z)
                self.face(color, (x, y, z + radius*.24), inner, tip)


def porch():
    trim = Carving()
    # The game mounts a 1.72 x .40 sign at (0, 1.88, 1.85). The carved
    # fascia behind it also decorates the unsigned residential versions.
    trim.beam((-.94, 1.902, 1.76), (.94, 1.902, 1.76), .408, chestnut, .11)
    trim.beam((-.9, 1.891, 1.819), (.9, 1.891, 1.819), .378, indigo, .006)
    trim.compass(0, 1.88, 1.819, .169)
    # Tuck in the lower corners. On a tight turn the camera looks past
    # the opposite sign at rail height before crossing the lane.
    for y, width in ((1.65, .826), (2.11, .94)):
        trim.beam((-width, y, 1.84), (width, y, 1.84), .058, oak, .14)
        trim.beam((-width, y, 1.915), (width, y, 1.915), .021, gold)
    for side in sides:
        x = side*.912
        trim.beam((x, 1.715, 1.84), (x, 2.11, 1.84), .093, chestnut, .16)
        trim.beam((x, 1.718, 1.925), (x, 2.08, 1.925), .022, brass)
        for y in (1.752, 1.909, 2.066):
            trim.compass(x, y, 1.945, .055)
        for i in range(3):
            trim.compass(side*(.256 + i*.211), 1.88, 1.819, .056)
        trim.beam((x, 1.787, .88), (x, 1.787, 1.82), .088, chestnut)
        trim.beam((x, 1.645, 1.37), (x, 1.787, 1.73), .055, brass)
    # Three overlapping rows of scalloped glazed tiles with raised lips.
    trim.beam((-1.07, 2.148, 1.48), (1.07, 2.148, 1.48), .058, chestnut, .93)
    tiles = ("a53e29", "bf4928", "d6602f", "e47737", "c4552d")
    for row in range(3):
        y, z = 2.164 + row*.057, 1.926 - row*.182
        for i in range(14):
            x = (i - 6.5)*.15
            color = tiles[(i*3 + row*4 + i//4) % len(tiles)]
            rim = [(x + .075*cos(j*pi/4), y, z + .046*sin(j*pi/4)) for j in range(5)]
            trim.face(color, *rim, (x-.075, y+.087, z-.225), (x+.075, y+.087, z-.225))
            for a, b in zip(rim, rim[1:]):
                trim.face("8a351f", a, b, (b[0], y-.025, b[2]), (a[0], y-.025, a[2]))
            trim.beam(rim[0], (x+.075, y+.087, z-.225), .013, "f29a4a")
    for side in sides:
        x = side*1.058
        trim.beam((x, 2.138, 1.966), (x, 2.328, 1.278), .057, brass)
        trim.lathe(x, 1.936, [(2.093, .022, oak), (2.163, .055, brass),
                              (2.217, .051, indigo), (2.298, .006, gold)])
    return trim.mesh("Tiled porch")


def climbers():
    trim, rng = Carving(), Random(509)
    greens = ("285735", "417631", "6c9629", "9dbd39")
    petals = ("cb285b", "ff6592", "ffbba2", "fff3c7", "e04056")
    # Rebuild the sides from the rear cut up to the front piers. The lower
    # sill and transom sit outside the six openings, clear of the workbenches.
    trim.beam((-1.931, .794, .099), (1.931, .794, .099), 1.588, shadow, .054)
    trim.beam((-1.942, 1.588, .699), (1.942, 1.588, .699), .059, chestnut, 1.33)
    trim.beam((-1.95, 1.65, 1.391), (1.95, 1.65, 1.391), .119, chestnut, .174)
    trim.beam((-1.95, 1.619, 1.484), (1.95, 1.619, 1.484), .024, brass)
    for side in sides:
        x = side*1.723
        trim.beam((x, 0, .671), (x, 1.593, .671), .379, "f1c480", 1.303)
        for dx in (-.172, .172):
            trim.beam((x+dx, .05, 1.307), (x+dx, 1.603, 1.307), .085, chestnut, .13)
            trim.beam((x+dx, .286, 1.379), (x+dx, 1.571, 1.379), .019, brass)
        for y in (.211, .848, 1.548):
            trim.beam((x, y, 1.294), (x, y, 1.379), .402, oak, .067)
            trim.beam((side*1.901, y, -.053), (side*1.901, y, 1.338), .071, chestnut, .088)
        trim.beam((x, 0, .715), (x, .193, .715), .431, "b88663", 1.383)
        # A broad return post bridges the different widths of the back walls.
        trim.beam((side*1.806, 0, .039), (side*1.806, 1.594, .039), .474, chestnut, .154)
        trim.beam((side*1.9, .132, .445), (side*1.9, 1.592, .445), .087, chestnut)
        for z in (.492, 1.255):
            trim.beam((side*1.923, .89, z), (side*1.923, 1.523, 1.747-z), .057, oak)
        # Hanging lamps on the gateposts stay outside the six framed bays.
        trim.beam((x, 1.5, 1.287), (x, 1.5, 1.529), .043, brass)
        trim.lathe(x, 1.48, [(1.003, .009, brass), (1.119, .103, gold),
                              (1.143, .103, brass), (1.332, .119, light),
                              (1.359, .136, gold), (1.456, .048, indigo), (1.509, .021, brass)])
        for sign in sides:
            trim.beam((x+sign*.061, 1.135, 1.558), (x+sign*.074, 1.334, 1.565), .017, brass)
        trim.compass(x, .587, 1.339, .135)
        spine = []
        for i in range(23 if side > 0 else 3):
            spine.append((side*(1.91 + .041*sin(i*.79)), 2.29 - i*.094, 1.49))
        for i in range(11):
            spine.insert(0, (side*(1.83 - i*.083), 2.29 - .19*sin(i*.21), 1.53))
        x = 1.86*side
        trim.beam((x, 1.717, 1.361), (x, 2.346, 1.361), .097, chestnut)
        trim.beam((x, 1.788, .66), (x, 1.788, 1.401), .098, oak)
        trim.beam((x, 2.114, .69), (x, 2.114, 1.498), .105, oak)
        trim.beam((.885*side, 2.113, 1.483), (1.95*side, 2.113, 1.483), .093, oak)
        for i, point in enumerate(spine):
            x, y, z = point
            if i:
                trim.beam(spine[i-1], point, .039, "5a5823")
            for j in range(4):
                a = rng.random()*tau
                dx, dy = .162*cos(a), .153*sin(a)
                crease = (x+dx*.52, y+dy*.52, z+.123)
                end = (x+dx, y+dy, z+.064)
                for sign in sides:
                    flank = (x+dx*.36+sign*dy*.31, y+dy*.36-sign*dx*.31, z+.051)
                    trim.face(rng.choice(greens), point, flank, end, crease)
            if i % 3 == 0:
                continue
            x, y, z = x+rng.uniform(-.085, .085), y+rng.uniform(-.079,.079), z+.154
            color, r = rng.choice(petals), rng.uniform(.057, .101)
            for j in range(5):
                a = j*tau/5 + i
                petal = [(x + r*k*cos(a+t), y + r*k*sin(a+t), z + r*h)
                         for t, k, h in ((-.62, .4, .22), (-.28, .96, .36),
                                         (.28, .96, .36), (.62, .4, .22))]
                trim.face(color, (x, y, z), *petal)
            trim.face("ffbe29", *((x + r*.31*cos(j*tau/5), y + r*.31*sin(j*tau/5), z+.027)
                                   for j in range(5)))
    # A crested blue pennant with pleated sides and a gilded hem.
    trim.beam((1.657, 2.495, .57), (1.657, 2.495, 1.707), .052, chestnut)
    trim.beam((1.175, 2.495, 1.701), (1.748, 2.495, 1.701), .039, brass)
    for side in sides:
        def fold(offset, y):
            return (1.459 + side*offset, y + offset*.74, 1.742 - offset*.213)
        for a, b, color in ((0, .103, blue), (.103, .143, indigo), (.143, .163, gold), (.163, .19, blue)):
            trim.face(color, fold(a, 1.824), fold(b, 1.824),
                      (1.459+side*b, 2.492, 1.698), (1.459+side*a, 2.492, 1.698))
        trim.beam(fold(0, 1.856), fold(.159, 1.856), .023, gold)
        for y in (2.432, 2.385):
            trim.beam((1.459, y, 1.728), (1.459 + side*.155, y, 1.707), .018, gold)
        trim.lathe(1.459 + side*.276, 1.701, [(2.442,.012,brass), (2.495,.046,gold), (2.551,.008,brass)])
    trim.compass(1.459, 2.182, 1.75, .138)
    trim.compass(1.459, 1.975, 1.757, .041)
    trim.compass(1.459, 2.418, 1.748, .042)
    return trim.mesh("Briar and pennant")


def rooftop(spire):
    trim = Carving()
    if spire:
        trim.lathe(0, 0, [(-.48, .203, oak), (.09, .203, chestnut), (.139, .263, brass),
                          (.193, .263, gold), (.226, .185, indigo), (.48, .185, light),
                          (.521, .298, blue), (.57, .298, brass), (.701, .164, indigo),
                          (.825, .094, blue), (1.04, .023, sky), (1.113, .054, gold),
                          (1.196, .005, brass)])
        for i in range(8):
            x, z = .185*cos(i*pi/4), .185*sin(i*pi/4)
            trim.beam((x, .205, z), (x, .507, z), .046, chestnut)
        return trim.mesh("Watch spire")
    trim.beam((0, -.69, 0), (0, .521, 0), .345, "c27b56")
    for j in range(9):
        y = -.198 + j*.078
        for side in sides:
            x = side*.087
            colors = ("914132", "a75239", "cc6745")
            trim.beam((x-.082, y, 0), (x+.082, y, 0), .071, colors[(j+side)%3], .361)
            trim.beam((0, y, x-.082), (0, y, x+.082), .071, colors[(j-side)%3], .361)
    for y, w, color in ((.488,.401,chestnut), (.555,.453,oak), (.608,.4,brass)):
        trim.beam((-w/2, y, 0), (w/2, y, 0), .065, color, w)
    for side in sides:
        trim.lathe(side*.097, 0, [(.619, .077, oak), (.792+side*.044, .069, "aa4529"),
                                  (.83+side*.044, .096, chestnut), (.865+side*.044, .094, oak),
                                  (.868+side*.044,.068, shadow)])
    return trim.mesh("Twin pots")


def textures():
    return {image.name: sha256(image.packed_file.data).digest()
            for image in bpy.data.images if image.packed_file}


def open_front(mesh):
    # Blender Z is height. The street faces -Y. Cut through the masonry
    # before deleting front faces, so a crossing wall keeps its roof and back.
    shell = bmesh.new()
    shell.from_mesh(mesh)
    for origin, normal in (((0, 0, 1.588), (0, 0, 1)), ((0, -.075, 0), (0, 1, 0))):
        bmesh.ops.bisect_plane(shell, geom=[*shell.verts, *shell.edges, *shell.faces],
                               plane_co=origin, plane_no=normal, dist=.00001)
    front = [face for face in shell.faces if face.calc_center_median().z < 1.588
             and face.calc_center_median().y < -.075]
    bmesh.ops.delete(shell, geom=front, context="FACES")
    bmesh.ops.triangulate(shell, faces=list(shell.faces))
    shell.to_mesh(mesh)
    shell.free()
    mesh.update()


def studies(house):
    # Keep just the six bays, their joinery, flowers and threshold. The
    # street supplies its own upper storey, chimney, side walls and roof.
    previous = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=str(house))
    fittings = {"Stone threshold", "Hammer beams", "Coursed foundation", "Masonry and eaves"}
    fittings.update(f"Study {i}" for i in range(1, 7))
    finishes = {"Lime": "Wall", "Glass": "Lamp", "Oak": "Beam",
                "Blocks": "Brick", "Paint": "Enamel", "Gilt": "Gilt"}
    bpy.ops.object.select_all(action="DESELECT")
    sections = set()
    for part in sorted(set(bpy.data.objects) - previous, key=lambda obj: obj.name):
        section, finish = part.name.rsplit(" • ", 1)
        if section not in fittings:
            bpy.data.objects.remove(part, do_unlink=True)
            continue
        sections.add(section)
        part.data.materials[0] = bpy.data.materials[finishes[finish]]
        part.select_set(True)
        bpy.context.view_layer.objects.active = part
    assert sections == fittings
    bpy.ops.object.join()
    joined = bpy.context.view_layer.objects.active
    mesh = joined.data
    # Seat the top beam flush under the new fascia. The old garden extended
    # above the studies and into the space reserved for the street roof.
    gallery = bmesh.new()
    gallery.from_mesh(mesh)
    bmesh.ops.bisect_plane(gallery, geom=[*gallery.verts, *gallery.edges, *gallery.faces],
                           plane_co=(0, 0, 1.56 / .459), plane_no=(0, 0, 1), clear_outer=True)
    gallery.to_mesh(mesh)
    gallery.free()
    mesh.name = "Six open studies"
    bpy.data.objects.remove(joined, do_unlink=True)
    return mesh


def build(source, house, destination):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=str(source))
    roofs = {
        "cottage": (False, -1.35, 3.94, .56, .89),
        "forge": (True, -.44, 3.87, .18, .77),
        "glasshouse": (True, 1.37, 2.24, .56, 1.03),
        "library": (True, -1.27, 4.62, .28, .84),
        "mill": (False, 1.23, 3.69, .39, 1.07),
        "observatory": (False, -1.58, 3.82, .22, .77),
    }
    if set(bpy.data.objects.keys()) != set(roofs):
        raise ValueError("Expected the six unadorned street shells from streets.py")
    original = textures()
    for style in roofs:
        open_front(bpy.data.objects[style].data)
    gallery = studies(house)
    canopy, vines, pots, tower = porch(), climbers(), rooftop(False), rooftop(True)
    for style, (spire, x, y, z, scale) in roofs.items():
        bays = bpy.data.objects.new(style + "_studies", gallery)
        bpy.context.collection.objects.link(bays)
        bays.parent = bpy.data.objects[style]
        bays.location = (0, -.99, 0)
        bays.scale = (.459,)*3
        for mesh in (canopy, vines, tower if spire else pots):
            part = bpy.data.objects.new(style + " " + mesh.name, mesh)
            bpy.context.collection.objects.link(part)
            part.parent = bpy.data.objects[style]
            if mesh in (pots, tower):
                part.location = x, -z, y
                part.scale = (scale,)*3
    destination.mkdir(parents=True, exist_ok=True)
    glb = destination / "streets.glb"
    if glb.resolve() == source.resolve():
        raise ValueError("Use a separate destination for the fitted kit")
    bpy.ops.export_scene.gltf(filepath=str(glb), export_format="GLB", export_animations=False,
                              export_vertex_color="ACTIVE", export_yup=True)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=str(glb))
    roots = [o for o in bpy.data.objects if not o.parent]
    assert {root.name for root in roots} == set(roofs)
    assert len(original) == 4 and textures() == original
    for root in roots:
        assert len(root.children) == 4
        bays = bpy.data.objects[root.name + "_studies"]
        assert bays.parent == root and (bays.location - Vector((0, -.99, 0))).length < 1e-6
        assert (bays.scale - Vector((.459,)*3)).length < 1e-6
        assert abs(bays.dimensions.z - 1.56) < 1e-5
        assert all(v.co.z >= 1.5879 or v.co.y >= -.0751 for v in root.data.vertices)
        roof = "Watch spire" if roofs[root.name][0] else "Twin pots"
        assert {part.data.name for part in root.children} == {"Tiled porch", "Briar and pennant", "Six open studies", roof}
        for part in root.children:
            assert part.data.color_attributes and part.data.users == (3 if part.data.name == roof else 6)
    print(f"Reimported {len(roots)} houses with six open bays each "
          f"and {len(original)} unchanged textures")
    for mesh in bpy.data.meshes:
        if mesh.users > 1:
            print(mesh.name, len(mesh.polygons), "triangles shared by", mesh.users, "houses")


if __name__ == "__main__":
    build(*(Path(p).resolve() for p in sys.argv[sys.argv.index("--")+1:]))
