import json
import os
import re
import shutil
import subprocess
import tempfile
from functools import wraps
from pathlib import Path
from typing import Annotated, Literal, NotRequired, TypedDict, cast

from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from pydantic import BaseModel, ConfigDict, Field, FiniteFloat

server = MCPServer("bramblewick-blender")


def tool(action):
    """Register a tool that tells the caller why it refused. The server hides any other exception."""
    @wraps(action)
    def explained(*args, **kwargs):
        try:
            return action(*args, **kwargs)
        except (ValueError, RuntimeError, OSError) as error:
            raise ToolError(str(error)) from error
    return server.tool()(explained)


DEFAULT_JOBS_DIR = Path.home() / ".local/share/bramblewick-blender/jobs"
JOB_ID_PATTERN = r"^[A-Za-z0-9_-]{1,64}$"
JobId = Annotated[str, Field(pattern=JOB_ID_PATTERN)]
Vector = tuple[FiniteFloat, FiniteFloat, FiniteFloat]
Quaternion = tuple[FiniteFloat, FiniteFloat, FiniteFloat, FiniteFloat]
ScaleFactor = Annotated[FiniteFloat, Field(gt=0, le=100)]


class Sculpt(BaseModel):
    model_config = ConfigDict(extra="forbid")
    center: Vector
    radius: Annotated[FiniteFloat, Field(gt=0)]
    delta: Vector


class Edit(BaseModel):
    model_config = ConfigDict(extra="forbid")
    part: str = Field(min_length=1, max_length=128)
    offset: Vector = (0, 0, 0)
    scale: tuple[ScaleFactor, ScaleFactor, ScaleFactor] = (1, 1, 1)
    degrees: Vector = (0, 0, 0)
    sculpt: Sculpt | None = None
    color: str | None = Field(None, pattern=r"^#[0-9a-fA-F]{6}$")


class Part(TypedDict):
    bounds: tuple[Vector, Vector] | None
    name: str
    part: str | None
    parent: str | None
    parent_id: str | None
    type: str
    location: Vector
    scale: Vector
    rotation: NotRequired[Quaternion]
    triangles: int
    materials: list[str]
    bones: list[str]


class JobResult(TypedDict):
    job: JobId
    directory: str


class ModelResult(JobResult):
    meshes: int
    triangles: int
    groups: list[str]
    edited: list[Part]


class CrossingResult(JobResult):
    passed: bool
    deck_samples: int
    max_error: float
    worst: Vector
    frames: int
    collisions: list[int]
    lift: float


def jobs_root() -> Path:
    return Path(os.environ.get("BRAMBLEWICK_JOBS_DIR", DEFAULT_JOBS_DIR)).expanduser().resolve()


def blender_executable() -> str:
    executable = os.environ.get("BLENDER_BIN") or shutil.which("blender")
    if executable:
        return executable
    mac_app = Path("/Applications/Blender.app/Contents/MacOS/Blender")
    if mac_app.is_file():
        return str(mac_app)
    raise FileNotFoundError("Install Blender 5.2 or set BLENDER_BIN to its executable")


def local_file(path: Path) -> bool:
    return path.resolve() == path and path.is_file()


def ready(directory: Path) -> bool:
    return not directory.is_symlink() and (
        not (directory / "job.json").exists() or local_file(directory / "result.json")
    )


def asset(root: Path, job: str, filename: str) -> Path:
    if not re.fullmatch(JOB_ID_PATTERN, job):
        raise ValueError("Use a job ID from list_models")
    directory = root / job
    if not ready(directory):
        raise ValueError(f"Job {job} is unavailable or has not completed")
    path = directory / filename
    if not local_file(path):
        raise ValueError(f"Missing local {filename} in {job}")
    return path


def run(root: Path, action: Literal["inspect", "edit", "crossing"], job: dict) -> dict:
    blender = blender_executable()
    out = Path(tempfile.mkdtemp(prefix=f"{action}-", dir=root))
    (out / "job.json").write_text(json.dumps({"action": action, **job}, allow_nan=False), encoding="utf-8")
    script = Path(__file__).resolve().with_name("blender_job.py")
    log_path = out / "blender.log"
    with log_path.open("w", encoding="utf-8") as log:
        try:
            result = subprocess.run(
                [
                    blender,
                    "--background",
                    "--factory-startup",
                    "--disable-autoexec",
                    "--offline-mode",
                    "--threads", "4",
                    "--python-exit-code", "1",
                    "--python", str(script),
                    "--", str(out),
                ],
                stdin=subprocess.DEVNULL,
                stdout=log,
                stderr=subprocess.STDOUT,
                timeout=300,
            )
        except subprocess.TimeoutExpired as error:
            raise RuntimeError(f"Blender job timed out. See {log_path}") from error
    result_path = out / "result.json"
    if result.returncode or not result_path.is_file():
        log = log_path.read_text(encoding="utf-8", errors="replace")
        reasons = re.findall(r"^\w+(?:Error|Exception): (.+)$", log, re.MULTILINE)
        raise RuntimeError(f"{reasons[-1] if reasons else 'Blender job failed.'}\nSee {log_path}")
    return {"job": out.name, "directory": str(out), **json.loads(result_path.read_text(encoding="utf-8"))}


@tool
def list_models() -> list[JobId]:
    """List local exported and edited models by job ID."""
    root = jobs_root()
    if not root.is_dir():
        return []
    return sorted(
        path.name for path in root.iterdir()
        if re.fullmatch(JOB_ID_PATTERN, path.name) and ready(path) and local_file(path / "model.glb")
    )


@tool
def inspect_model(job: JobId, render: bool = False) -> ModelResult:
    """Save an editable Blend file, GLB, parts and optional front/back PNGs in a new job."""
    root = jobs_root()
    source = asset(root, job, "model.glb")
    return cast(ModelResult, run(root, "inspect", {"input": str(source), "edits": [], "render": render}))


@tool
def find_parts(job: JobId, search: str = "", offset: Annotated[int, Field(ge=0)] = 0) -> list[Part]:
    """Search parts by name, ID, parent, material or bone. Returns up to 30 parts per page."""
    path = asset(jobs_root(), job, "parts.json")
    parts: list[Part] = json.loads(path.read_text(encoding="utf-8"))
    query = search.casefold()
    found = []
    for part in parts:
        labels = [part["name"], part["part"], part["parent"], *part["materials"], *part["bones"]]
        if not query or any(query in label.casefold() for label in labels if label):
            found.append(part)
    return found[offset : offset + 30]


@tool
def edit_model(
    job: JobId,
    edits: Annotated[list[Edit], Field(min_length=1, max_length=64)],
    render: bool = True,
) -> ModelResult:
    """Edit named parts or catalog IDs. Use parent-space XYZ for offsets and local axes for scale, rotation and sculpt."""
    root = jobs_root()
    source = asset(root, job, "model.glb")
    record = {
        "input": str(source),
        "edits": [edit.model_dump() for edit in edits],
        "render": render,
    }
    return cast(ModelResult, run(root, "edit", record))


@tool
def check_crossing(job: JobId, lift: FiniteFloat = 0) -> CrossingResult:
    """Check the deck and sampled boat poses in both directions. Lift raises the vessel for a negative control."""
    root = jobs_root()
    source = asset(root, job, "model.glb")
    route = asset(root, job, "source.json")
    record = {"input": str(source), "route": str(route), "lift": lift}
    return cast(CrossingResult, run(root, "crossing", record))


if __name__ == "__main__":
    server.run(transport="stdio")
