"""Render the Loom material atlas. No session or recording geometry is used.
blender --background --factory-startup --disable-autoexec -t 2 -P silk.py
"""
from pathlib import Path
from math import sin, cos, tau
import bpy
from mathutils import Vector

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene


def material(name, rgb, metallic, roughness, emission=0):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    inputs = mat.node_tree.nodes.get('Principled BSDF').inputs
    for key, value in [('Base Color', (*rgb, 1)), ('Metallic', metallic),
                       ('Roughness', roughness), ('Emission Color', (*rgb, 1)),
                       ('Emission Strength', emission), ('Sheen Weight', .19),
                       ('Coat Weight', .15)]:
        inputs[key].default_value = value
    return mat


def obj(name, data):
    ob = bpy.data.objects.new(name, data)
    scene.collection.objects.link(ob)
    return ob


def yarn(points, radius, mat):
    c = bpy.data.curves.new(mat.name, 'CURVE')
    c.dimensions = '3D'
    c.bevel_depth = radius
    c.bevel_resolution = 2
    spline = c.splines.new('POLY')
    spline.points.add(len(points)-1)
    spline.points.foreach_set('co', [v for p in points for v in (*p, 1)])
    obj(mat.name, c)
    c.materials.append(mat)


# Six plies, each with a second lay of filaments. Phase repeats at both
# boundaries of the orthographic camera to continue around long curves.
silver = material('Champagne', (.92, .7, .4), .87, .2)
gold = material('Brushed gold', (.76, .334, .087), .94, .24)
brass = material('Shadowed brass', (.36, .133, .039), .92, .34)
for row, (name, color) in enumerate([
    ('Cerulean', (.12, .49, .84)), ('Verdigris', (.016, .41, .35)),
    ('Iris', (.27, .094, .53)), ('Honey', (.95, .39, .055)),
    ('Slate', (.108, .176, .24)),
]):
    y = 2.5 - row
    core, spun, gleam, optical = [
        material(name + suffix, tuple(c * value for c in color), metal, rough, glow)
        for suffix, value, metal, rough, glow in [
            (' base', .19, .32, .52, 0), (' spun', .68, .42, .34, .055),
            (' gleam', 1, .56, .29, .15), (' optical', 1, .42, .3, .85)]]
    yarn([(-5, y, 0), (5, y, 0)], .25, core)
    for i in range(6):
        ply = []
        filaments = [[] for _ in range(11)]
        for k in range(-20, 421):
            t = k / 400
            phase = tau * (i / 6 + 1 * t) + .12 * sin(t * tau * 3)
            p = Vector((8*t-4, y+.25*cos(phase), .25*sin(phase)))
            ply.append(p)
            for j, fil in enumerate(filaments):
                a = phase + tau * (j/11 + 3*t)
                fil.append(p + Vector((0, .122*cos(a), .122*sin(a))))
        yarn(ply, .126, spun if i % 3 else gleam)
        for j, fil in enumerate(filaments):
            mat = optical if j in (1, 6) and i in (0, 4) else (
                silver if j in (4, 5) and i == 3 else (gleam, core, spun, spun)[j % 4])
            yarn(fil, .019 if j % 2 else .03, mat)

for i in range(-4, 5):
    bpy.ops.mesh.primitive_torus_add(major_radius=.417, minor_radius=.054,
        major_segments=64, minor_segments=16, location=(i*.098, -2.5, 0),
        rotation=(0, tau/4, 0))
    ring = bpy.context.object
    ring.data.materials.append((silver, gold, brass, gold, silver)[abs(i)])
    for poly in ring.data.polygons:
        poly.use_smooth = True

for name, position, rgb, power, w, h in [
    ('Silk strip', (0, 4, 4), (.8, .96, 1), 680, 14, .48),
    ('Amber rim', (2, -3, 1.4), (1, .51, .21), 175, 10, .3),
    ('Indigo', (-1, -5, .35), (.34, .53, 1), 260, 11, .34),
    ('Softbox', (-2, 0, 5), (.69, .82, 1), 90, 3, 5)]:
    lamp = bpy.data.lights.new(name, 'AREA')
    lamp.energy, lamp.color, lamp.shape, lamp.size, lamp.size_y = power, rgb, 'RECTANGLE', w, h
    light = obj(name, lamp)
    light.location = position
    light.rotation_euler = (-Vector(position)).to_track_quat('-Z', 'Y').to_euler()

scene.world = bpy.data.worlds.new('Black studio')
scene.world.color = (.017, .02, .027)
camera = bpy.data.cameras.new('Material strips')
camera.type, camera.ortho_scale = 'ORTHO', 8
scene.camera = obj(camera.name, camera)
scene.camera.location.z = 12
scene.render.engine = 'CYCLES'
scene.cycles.samples, scene.cycles.max_bounces, scene.cycles.use_denoising = 16, 4, True
scene.render.resolution_x, scene.render.resolution_y = 512, 384
scene.render.resolution_percentage = 100
scene.render.film_transparent = True
scene.view_settings.view_transform = 'AgX'
scene.view_settings.look = 'AgX - Medium High Contrast'
scene.render.image_settings.file_format = 'WEBP'
scene.render.image_settings.quality = 94
scene.render.filepath = str(Path(__file__).with_name('silk.webp'))
bpy.ops.render.render(write_still=True)
