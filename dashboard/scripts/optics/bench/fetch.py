"""Fetch the exact Poly Haven meshes and maps used in the workbench."""
import hashlib
import json
from pathlib import Path
import subprocess

root = Path(__file__).resolve().parent
for name, asset in json.loads((root / "sources.json").read_text()).items():
    path = root / "assets" / name
    path.parent.mkdir(parents=True, exist_ok=True)
    if not path.exists():
        payload = subprocess.check_output(["curl", "-fsSL", asset["url"]])
    else:
        payload = path.read_bytes()
    if hashlib.sha256(payload).hexdigest() != asset["sha256"]:
        raise SystemExit(f"Unexpected contents for {name}")
    if not path.exists():
        path.write_bytes(payload)
