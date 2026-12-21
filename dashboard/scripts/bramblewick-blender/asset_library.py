"""Turn one or more exported model collections into a Blender Asset Library."""
import hashlib
import json
import sys
import tempfile
import uuid
from collections import defaultdict
from pathlib import Path

import bpy
from mathutils import Vector

sys.path.insert(0, str(Path(__file__).resolve().parent))
from blender_job import render


def member(root, name):
    path = (root / name).resolve()
    if not path.is_relative_to(root):
        raise ValueError(f"Outside collection: {name}")
    return path


def add_asset(root, entry, catalog_id, index):
    source = member(root, entry["path"])
    digest = hashlib.sha256(source.read_bytes()).hexdigest()
    if digest != entry["sha256"]:
        raise ValueError(f"Changed asset: {source}")
    scene = bpy.context.scene
    prior = set(scene.collection.objects)
    bpy.ops.import_scene.gltf(filepath=str(source), import_pack_images=True,
                              import_scene_as_collection=False, import_select_created_objects=False)
    bpy.context.view_layer.update()
    imported = [obj for obj in scene.collection.objects if obj not in prior]
    # Keep shared mesh data in the same file, but expose each variant as its
    # own draggable collection. A kit imported as one object overlaps at zero.
    roots = entry.get("roots")
    if not roots:
        place(entry, imported, catalog_id, index)
        return 1
    variants = {obj.name: obj for obj in imported if not obj.parent}
    if set(variants) != set(roots):
        raise ValueError(f"Unexpected roots in {source}: {list(variants)}")
    for offset, name in enumerate(roots):
        obj = variants[name]
        part = dict(entry, id=name + "-facade", title=name.capitalize() + " façade", root=name)
        place(part, [obj, *obj.children_recursive], catalog_id, index + offset)
    return len(roots)


def place(entry, imported, catalog_id, index):
    scene = bpy.context.scene
    meshes = [obj for obj in imported if obj.type == "MESH"]
    corners = [obj.matrix_world @ Vector(corner) for obj in meshes for corner in obj.bound_box]
    if not corners:
        raise ValueError(f"Missing meshes in {entry['path']}")
    asset = bpy.data.collections.new(entry["title"])
    for obj in imported:
        asset.objects.link(obj)
        scene.collection.objects.unlink(obj)
    asset.asset_mark()
    asset.asset_data.catalog_id = catalog_id
    asset.asset_data.description = f"{entry['title']} · {entry['path']}"
    asset["source_id"] = entry["id"]
    asset["source_sha256"] = entry["sha256"]
    asset["source_model"] = entry["path"]
    if "root" in entry:
        asset["source_root"] = entry["root"]
    tags = [entry["id"], entry.get("source"), entry.get("stage"), *entry["aliases"]]
    for tag in dict.fromkeys(filter(None, tags)):
        asset.asset_data.tags.new(tag.split("/")[-1])
    with tempfile.TemporaryDirectory(prefix="bramblewick-thumbnail-") as directory:
        preview = Path(directory) / "asset.png"
        render(meshes, asset, [(preview, (0.48, -1, 0.44))], 320)
        with bpy.context.temp_override(id=asset):
            loaded = bpy.ops.ed.lib_id_load_custom_preview(filepath=str(preview))
        if "FINISHED" not in loaded or not asset.preview or not all(asset.preview.image_size):
            raise RuntimeError(f"Could not attach thumbnail to {asset.name}")

    # Display a shelf of instances without changing the parts' authored units,
    # relative transforms or pivots when dragged from the Asset Browser.
    instance = bpy.data.objects.new(asset.name, None)
    scene.collection.objects.link(instance)
    instance.instance_type = 'COLLECTION'
    instance.instance_collection = asset
    low = Vector(map(min, zip(*corners)))
    high = Vector(map(max, zip(*corners)))
    scale = 3.6 / max(high - low)
    instance.scale = (scale,) * 3
    center = (low + high) * .5
    center.z = low.z
    instance.location = Vector(((index % 5) * 5, (index // 5) * 5, 0)) - center * scale


def build(output, roots):
    output.mkdir()
    lines = ["VERSION 1"]
    seen = set()
    for root in roots:
        catalog = json.loads((root / "collection.json").read_text())
        categories = defaultdict(list)
        for entry in catalog["assets"]:
            categories[entry["category"]].append(entry)
        for category, entries in sorted(categories.items()):
            label = f"{root.name}/{category}"
            if any(c in category for c in "/\\:\n") or category in {"", ".", ".."}:
                raise ValueError(category)
            identifier = str(uuid.uuid5(uuid.NAMESPACE_URL, "bramblewick/" + label))
            lines.append(f"{identifier}:{label}:{category}")
            bpy.ops.wm.read_factory_settings(use_empty=True)
            bpy.context.preferences.filepaths.save_version = 0
            count = 0
            for entry in entries:
                if entry["sha256"] in seen:
                    continue
                count += add_asset(root, entry, identifier, count)
                seen.add(entry["sha256"])
            if count:
                directory = output / root.name
                directory.mkdir(exist_ok=True)
                dest = directory / (category + ".blend")
                if dest.exists():
                    raise FileExistsError(dest)
                bpy.ops.wm.save_as_mainfile(filepath=str(dest), compress=True)
                print(f"{label}: {count} assets", flush=True)
    (output / "blender_assets.cats.txt").write_text("\n".join(lines) + "\n")


if __name__ == "__main__":
    target, *inputs = [Path(arg).resolve() for arg in sys.argv[sys.argv.index("--") + 1:]]
    if not inputs:
        raise ValueError("Supply a new library path and at least one exported collection")
    build(target, inputs)
