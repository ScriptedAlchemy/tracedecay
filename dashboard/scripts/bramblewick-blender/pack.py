"""Package self-contained Blender exports for the production world."""
import gzip
from hashlib import sha256
import json
from pathlib import Path
import struct
import sys

destination = Path(__file__).resolve().parents[2] / "src/workspaces/agents/squad/village/interiors"
destination.mkdir(exist_ok=True)
for source in map(Path, sys.argv[1:]):
    data = source.read_bytes()
    magic, version, length, size, kind = struct.unpack_from("<4sIII4s", data)
    if (magic, version, length, kind) != (b"glTF", 2, len(data), b"JSON"):
        raise ValueError(f"{source} must be a binary glTF 2 export")
    doc = json.loads(data[20 : 20 + size])
    if any("uri" in item for item in doc["buffers"] + doc.get("images", [])):
        raise ValueError(f"Embed images and buffers in {source}")
    packed = gzip.compress(data, mtime=0)
    (destination / (source.name + ".gz")).write_bytes(packed)
    print(source.name, sha256(data).hexdigest(), len(packed))
