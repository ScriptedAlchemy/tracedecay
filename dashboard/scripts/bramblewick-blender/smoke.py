import asyncio
import json
import os
import re
import shutil
import subprocess
import sys
from math import cos, isclose, radians
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

from agent import JOB_ID_PATTERN, asset, blender_executable, jobs_root


def reopen_blend(directory, expected):
    check = """
import sys
import bpy

part, mesh_count, triangle_count = sys.argv[sys.argv.index('--') + 1:]
meshes = [obj for obj in bpy.context.scene.objects if obj.type == 'MESH']
assert len(meshes) == int(mesh_count)
assert sum(len(obj.data.loop_triangles) for obj in meshes) == int(triangle_count)
assert all(image.packed_file for image in bpy.data.images if image.source == 'FILE')
obj = next(obj for obj in meshes if obj.get('bwPart') == part)
assert obj.parent.name == 'ear'
assert obj.active_material.name.startswith('#e7b095')
assert obj.get('bwSculptVertices', 0) > 0
vertex = obj.data.vertices[0]
before = vertex.co.x
vertex.co.x += 0.125
obj.data.update()
assert abs(vertex.co.x - before - 0.125) < 1e-5
print(f'Reopened editable Blend with {len(meshes)} meshes and {triangle_count} triangles')
"""
    subprocess.run(
        [
            blender_executable(),
            "--background",
            "--factory-startup",
            "--disable-autoexec",
            "--offline-mode",
            "--python-exit-code", "1",
            str(directory / "model.blend"),
            "--python-expr", check,
            "--", *map(str, expected),
        ],
        check=True,
        timeout=60,
    )


def indexed_parts(directory):
    records = json.loads((directory / "parts.json").read_text(encoding="utf-8"))
    parts = {part["part"]: part for part in records if part["part"] is not None}
    assert parts and len(parts) == sum(part["part"] is not None for part in records)
    return parts


def three_parts(directory):
    subprocess.run(
        ["node", str(Path(__file__).with_name("catalog.cjs")), "verify", directory.name],
        env={**os.environ, "BRAMBLEWICK_JOBS_DIR": str(directory.parent)},
        check=True, timeout=60,
    )
    report = json.loads((directory / "three.json").read_text(encoding="utf-8"))
    parts = {part["id"]: part for part in report["parts"]}
    assert len(parts) == len(report["parts"])
    return parts


async def check_model(call, rabbit, root):
    original = await call("inspect_model", job=rabbit)
    groups = await call("find_parts", job=original["job"], search="ears")
    ears = next(part for part in groups if part["name"] == "ears")
    assert ears["parent"] == "head"
    shell = "ear-shell-left"
    [candidate] = await call("find_parts", job=original["job"], search=shell)
    assert candidate["parent"] == "ear"
    tip = candidate["part"]
    edited = await call("edit_model", job=rabbit, edits=[
        {"part": ears["part"], "scale": [1, 1, 1.12], "degrees": [0, 4, 0]},
        {"part": ears["part"], "degrees": [0, 6, 0]},
        {"part": shell, "color": "#e7b095", "sculpt": {
            "center": [0, 0, 1], "radius": 0.8, "delta": [0.18, 0, 0.12],
        }},
    ])
    loaded = await call("inspect_model", job=edited["job"])
    for metric in ("meshes", "triangles"):
        assert original[metric] == edited[metric] == loaded[metric] > 0

    before = indexed_parts(Path(original["directory"]))
    after = indexed_parts(Path(loaded["directory"]))
    assert before.keys() == after.keys()
    for part, old in before.items():
        new = after[part]
        assert new["parent"] == old["parent"]
        assert new["triangles"] == old["triangles"]
        if part == tip:
            assert any(material.startswith("#e7b095") for material in new["materials"])
            assert isclose(new["bounds"][1][2], old["bounds"][1][2] + 0.12, abs_tol=1e-5)
        elif old["bounds"]:
            assert all(isclose(a, b, abs_tol=1e-5)
                       for old_corner, new_corner in zip(old["bounds"], new["bounds"], strict=True)
                       for a, b in zip(old_corner, new_corner, strict=True))

    edited_ears = after[ears["part"]]
    assert isclose(edited_ears["scale"][2], ears["scale"][2] * 1.12, abs_tol=1e-5)
    cosine = abs(sum(a * b for a, b in zip(edited_ears["rotation"], ears["rotation"], strict=True)))
    assert isclose(cosine, cos(radians(10) / 2), abs_tol=1e-5)
    print(f"GLB round trip kept {len(after)} part IDs, hierarchy, geometry, ear transforms, sculpt and tint", flush=True)

    directory = Path(edited["directory"])
    for name in ("front.png", "back.png"):
        with (directory / name).open("rb") as image:
            assert image.read(8) == b"\x89PNG\r\n\x1a\n"
    reopen_blend(directory, (tip, edited["meshes"], edited["triangles"]))

    source = three_parts(root / rabbit)
    result = three_parts(directory)
    assert source.keys() == result.keys() == before.keys()
    for key, part in source.items():
        assert result[key].get("parentId") == part.get("parentId")
        assert result[key]["triangles"] == part["triangles"]
    assert result[tip]["color"] == "e7b095" != source[tip]["color"]
    # Blender's local Z is the exported model's Y.
    assert isclose(result[tip]["bounds"][1], source[tip]["bounds"][1] + 0.12, abs_tol=1e-5)
    assert isclose(result[ears["part"]]["scale"][1], source[ears["part"]]["scale"][1] * 1.12, abs_tol=1e-5)


async def check_mcp(root, rabbit, harbor, alias):
    config = StdioServerParameters(
        command=sys.executable,
        args=[str(Path(__file__).with_name("agent.py"))],
        env={**os.environ, "BRAMBLEWICK_JOBS_DIR": str(root)},
    )
    async with stdio_client(config) as streams, ClientSession(*streams) as client:
        await client.initialize()
        tools = {tool.name: tool for tool in (await client.list_tools()).tools}
        assert {"list_models", "inspect_model", "find_parts", "edit_model", "check_crossing"} <= tools.keys()
        assert "triangles" in tools["edit_model"].output_schema["properties"]

        async def call(name, **args):
            result = await client.call_tool(name, args)
            if result.is_error:
                raise ValueError(result.content)
            data = result.structured_content
            return data.get("result", data)

        assert set(await call("list_models")) == {rabbit, harbor}
        await check_model(call, rabbit, root)
        invalid_requests = [
            ("inspect_model", {"job": "../"}, "pattern"),
            ("edit_model", {"job": rabbit, "edits": []}, "at least 1"),
            ("edit_model", {"job": rabbit, "edits": [{"part": "ears", "scale": [1, 2]}]}, "scale"),
            ("edit_model", {"job": rabbit, "edits": [{"part": "no-such-part"}]}, "no-such-part matched 0 objects"),
            ("inspect_model", {"job": "no-such-job"}, "Missing local model.glb"),
        ]
        if alias:
            invalid_requests.append(("inspect_model", {"job": alias}, "unavailable"))
        for name, args, reason in invalid_requests:
            refusal = await client.call_tool(name, args)
            assert refusal.is_error and reason in refusal.content[0].text, refusal.content

        for lift in (0, 1.5):
            result = await call("check_crossing", job=harbor, lift=lift)
            print(json.dumps({k: v for k, v in result.items() if k not in {"job", "directory"}}), flush=True)
            assert result["passed"] == (lift == 0)
            assert bool(result["collisions"]) == (lift > 0)
            assert result["frames"] > 100 and result["deck_samples"] >= 200
            assert result["max_error"] < 0.035


def main(rabbit, harbor):
    if rabbit == harbor or any(not re.fullmatch(JOB_ID_PATTERN, job) for job in (rabbit, harbor)):
        raise ValueError("Use distinct rabbit and crossing job IDs")
    source = jobs_root()
    with TemporaryDirectory(prefix="bramblewick-smoke-") as scratch:
        root = Path(scratch)
        for job, files in ((rabbit, ["model.glb"]), (harbor, ["model.glb", "source.json"])):
            (root / job).mkdir()
            for name in files:
                shutil.copyfile(asset(source, job, name), root / job / name)
        alias = None
        if os.name == "posix":
            alias = f"linked-{uuid4().hex}"
            (root / alias).symlink_to(root / rabbit, target_is_directory=True)
        asyncio.run(check_mcp(root, rabbit, harbor, alias))


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("Usage: python smoke.py RABBIT_JOB CROSSING_JOB")
    main(*sys.argv[1:])
