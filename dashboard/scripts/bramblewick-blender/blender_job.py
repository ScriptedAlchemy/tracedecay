import json
import math
import sys
from pathlib import Path

import bpy
from mathutils import Matrix, Quaternion, Vector
from mathutils.bvhtree import BVHTree

DECK_TOLERANCE = 0.035


def geometry(obj):
    vertices = [obj.matrix_world @ v.co for v in obj.data.vertices]
    faces = [tuple(p.vertices) for p in obj.data.polygons]
    if not faces:
        raise ValueError(f"{obj.name} has no geometry")
    return vertices, faces


def check_crossing(record, lift):
    vertices, faces = geometry(bpy.data.objects["Bridge"])
    bridge = BVHTree.FromPolygons(vertices, faces)
    hull, hull_faces = geometry(bpy.data.objects["Boat"])
    errors = []
    for x, y, z in record["points"]:
        hit = bridge.ray_cast(Vector((x, -z, y + 0.3)), Vector((0, 0, -1)), 0.65)[0]
        if hit is None:
            raise ValueError("Missing walking surface")
        errors.append(abs(hit.z - y))
    collisions = []
    sides = []
    for index, (x, y, z, yaw) in enumerate(record["frames"]):
        side = z > record["crossing"]
        if not sides or sides[-1] != side:
            sides.append(side)
        transform = Matrix.Translation((x, -z, y + lift)) @ Matrix.Rotation(yaw, 4, "Z")
        boat = BVHTree.FromPolygons([transform @ v for v in hull], hull_faces)
        if bridge.overlap(boat):
            collisions.append(index)
    if sides != [True, False, True] or len(errors) < 200:
        raise ValueError("Incomplete crossing or deck coverage")
    max_error = max(errors)
    return dict(
        passed=not collisions and max_error < DECK_TOLERANCE,
        deck_samples=len(errors),
        max_error=max_error,
        worst=record["points"][errors.index(max_error)],
        frames=len(record["frames"]),
        collisions=collisions,
        lift=lift,
    )


def describe(obj):
    bounds = (
        [[fn(v[i] for v in obj.bound_box) for i in range(3)] for fn in (min, max)]
        if obj.type == "MESH"
        else None
    )
    return dict(
        bounds=bounds,
        name=obj.name,
        part=obj.get("bwPart"),
        parent=obj.parent.name if obj.parent else None,
        parent_id=obj.parent.get("bwPart") if obj.parent else None,
        type=obj.type,
        location=list(obj.location),
        scale=list(obj.scale),
        rotation=list(object_rotation(obj)),
        triangles=len(obj.data.loop_triangles) if obj.type == "MESH" else 0,
        materials=[s.material.name for s in obj.material_slots if s.material],
        bones=[b.name for b in obj.data.bones] if obj.type == "ARMATURE" else [],
    )


def object_rotation(obj):
    if obj.rotation_mode == "QUATERNION":
        return obj.rotation_quaternion.copy()
    if obj.rotation_mode == "AXIS_ANGLE":
        angle, *axis = obj.rotation_axis_angle
        return Quaternion(axis, angle)
    return obj.rotation_euler.to_quaternion()


def edit(change):
    selector = change["part"]
    objects = bpy.context.scene.objects
    matches = [obj for obj in objects if obj.get("bwPart") == selector]
    if not matches:
        matches = [obj for obj in objects if obj.name == selector]
    if len(matches) != 1:
        raise ValueError(f"{selector} matched {len(matches)} objects")
    obj = matches[0]
    obj.location += Vector(change["offset"])
    obj.scale = [a * b for a, b in zip(obj.scale, change["scale"], strict=True)]
    if any(change["degrees"]):
        rotation = object_rotation(obj)
        for axis, degrees in zip("XYZ", change["degrees"], strict=True):
            rotation @= Matrix.Rotation(math.radians(degrees), 3, axis).to_quaternion()
        obj.rotation_mode = "QUATERNION"
        obj.rotation_quaternion = rotation
    brush = change.get("sculpt")
    if brush:
        if obj.type != "MESH" or obj.data.shape_keys or obj.find_armature():
            raise ValueError("Sculpt a rigid mesh without shape keys")
        obj.data = obj.data.copy()
        center = Vector(brush["center"])
        delta = Vector(brush["delta"])
        affected = 0
        for v in obj.data.vertices:
            weight = 1 - (v.co - center).length / brush["radius"]
            if weight <= 0:
                continue
            v.co += delta * (weight**2 * (3 - 2 * weight))
            affected += 1
        if not affected:
            raise ValueError("Brush missed the mesh. Check local bounds.")
        obj.data.update()
        if obj.data.has_custom_normals:
            with bpy.context.temp_override(object=obj, active_object=obj):
                bpy.ops.mesh.customdata_custom_splitnormals_clear()
        obj["bwSculptVertices"] = affected
    color = change.get("color")
    if color:
        if obj.type != "MESH" or len(obj.material_slots) != 1 or obj.active_material is None:
            raise ValueError("Choose a mesh with one material")
        mat = obj.active_material.copy()
        obj.material_slots[0].link = "OBJECT"
        obj.material_slots[0].material = mat
        nodes = mat.node_tree.nodes if mat.node_tree else []
        shader = next((node for node in nodes if node.type == "BSDF_PRINCIPLED"), None)
        if shader is None:
            raise ValueError("Choose a mesh with a Principled BSDF material")
        socket = shader.inputs["Base Color"]
        rgb = [int(color[i : i + 2], 16) / 255 for i in (1, 3, 5)]
        linear = [v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4 for v in rgb] + [1]
        if socket.is_linked:
            node = socket.links[0].from_node
            if node.type == "MIX" and node.blend_type == "MULTIPLY":
                socket = next(i for i in node.inputs if i.enabled and not i.is_linked and i.type == "RGBA")
            elif node.type == "TEX_IMAGE":
                mix = mat.node_tree.nodes.new("ShaderNodeMix")
                mix.data_type = "RGBA"
                mix.blend_type = "MULTIPLY"
                mix.inputs[0].default_value = 1
                a, b = [i for i in mix.inputs if i.type == "RGBA"]
                mat.node_tree.links.new(socket.links[0].from_socket, a)
                mat.node_tree.links.new(next(o for o in mix.outputs if o.type == "RGBA"), socket)
                socket = b
            else:
                raise ValueError(f"Cannot tint {selector}: it takes its color from vertex paint. Change the generator that paints it."
                                 if node.type in {"VERTEX_COLOR", "ATTRIBUTE"} else f"Cannot tint {selector}: unsupported material graph.")
        socket.default_value = linear
        mat.diffuse_color = linear
        mat.name = color
        obj["tint"] = color
    return obj


def render(meshes, collection, views, resolution):
    scene = bpy.data.scenes.new("Bramblewick studio")
    scene.collection.children.link(collection)
    studio = bpy.data.collections.new("Lighting")
    scene.collection.children.link(studio)
    scene.render.engine = "CYCLES"
    scene.cycles.samples = 5
    scene.cycles.use_denoising = True
    scene.render.resolution_x = scene.render.resolution_y = resolution
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.world = bpy.data.worlds.new("Studio")
    scene.world.color = (0.42, 0.47, 0.55)
    scene.render.film_transparent = True
    corners = [o.matrix_world @ Vector(v) for o in meshes for v in o.bound_box]
    low, high = [Vector([fn(v[i] for v in corners) for i in range(3)]) for fn in (min, max)]
    center, span = (low + high) * 0.5, (high - low).length

    def place(data, location):
        obj = bpy.data.objects.new(data.name, data)
        studio.objects.link(obj)
        obj.location = location
        obj.rotation_euler = (center - location).to_track_quat("-Z", "Y").to_euler()
        return obj

    lights = []
    camera_data = bpy.data.cameras.new("Inspection camera")
    try:
        for direction, energy in [((-0.6, -1, 1.2), 26), ((1, 0.6, 0.7), 16)]:
            light = bpy.data.lights.new("Area light", "AREA")
            lights.append(light)
            light.energy, light.size = energy * span**2, span
            place(light, center + Vector(direction) * span)
        camera = scene.camera = place(camera_data, center + Vector((0, -span, 0)))
        camera_data.type = "ORTHO"
        camera_data.ortho_scale = span * 0.96
        camera_data.clip_end = max(1000, span * 10)
        for path, vector in views:
            camera.location = center + Vector(vector) * span * 2
            camera.rotation_euler = (center - camera.location).to_track_quat("-Z", "Y").to_euler()
            scene.render.filepath = str(path)
            bpy.ops.render.render(write_still=True, scene=scene.name)
    finally:
        world = scene.world
        for obj in list(studio.objects):
            bpy.data.objects.remove(obj, do_unlink=True)
        bpy.data.scenes.remove(scene)
        bpy.data.collections.remove(studio)
        bpy.data.cameras.remove(camera_data)
        for light in lights:
            bpy.data.lights.remove(light)
        bpy.data.worlds.remove(world)


def main():
    out = Path(sys.argv[sys.argv.index("--") + 1])
    job = json.loads((out / "job.json").read_text(encoding="utf-8"))
    bpy.ops.wm.read_factory_settings(use_empty=True)
    if "FINISHED" not in bpy.ops.import_scene.gltf(filepath=job["input"], merge_vertices=False):
        raise RuntimeError("Could not import the source GLB")
    if job["action"] == "crossing":
        result = check_crossing(json.loads(Path(job["route"]).read_text(encoding="utf-8")), job["lift"])
    elif job["action"] in {"inspect", "edit"}:
        result = write_model(out, job)
    else:
        raise ValueError(f"Unknown Blender job: {job['action']}")
    result_path = out / "result.json"
    temporary_result = result_path.with_suffix(".tmp")
    temporary_result.write_text(json.dumps(result, indent=2, allow_nan=False), encoding="utf-8")
    temporary_result.replace(result_path)


def write_model(out, job):
    changed = [edit(c) for c in job["edits"]]
    bpy.context.view_layer.update()
    meshes = [o for o in bpy.context.scene.objects if o.type == "MESH"]
    if not meshes:
        raise ValueError("No mesh geometry")
    objects = [describe(o) for o in bpy.context.scene.objects]
    (out / "parts.json").write_text(json.dumps(objects, indent=2, allow_nan=False), encoding="utf-8")
    bpy.ops.file.pack_all()
    if "FINISHED" not in bpy.ops.wm.save_as_mainfile(filepath=str(out / "model.blend")):
        raise RuntimeError("Could not save the editable Blend file")
    if "FINISHED" not in bpy.ops.export_scene.gltf(
        filepath=str(out / "model.glb"), export_format="GLB", export_extras=True
    ):
        raise RuntimeError("Could not export the edited GLB")
    if job["render"]:
        collection = bpy.data.collections.new("Model")
        for obj in bpy.context.scene.objects:
            collection.objects.link(obj)
        try:
            render(meshes, collection, [(out / "front.png", (0.3, -1, 0.15)),
                                        (out / "back.png", (-0.3, 1, 0.15))], 640)
        finally:
            bpy.data.collections.remove(collection)
    return dict(
        meshes=len(meshes),
        triangles=sum(o["triangles"] for o in objects),
        groups=[o["name"] for o in objects if o["type"] != "MESH"][:60],
        edited=[describe(o) for o in changed],
    )


if __name__ == "__main__":
    main()
