"""Load the experimental C symbols only in this disposable Node process."""
from collections import Counter, defaultdict
import os
from pathlib import Path
from statistics import median
import subprocess


def summarize(lines):
    # The synchronous query marker follows all Rust records for one request.
    blocks = defaultdict(lambda: defaultdict(Counter))
    walks = Counter()
    current = Counter()
    sizes = []
    empty = []
    for line in lines:
        kind, *fields = line.split()
        if kind == "coverage":
            print(line)
        elif kind == "query":
            name, mode, block, elapsed = fields
            if mode in ("verify", "cases"):
                if not current["verified"]:
                    raise SystemExit(f"No differential traversal for {name}. Check blood_probe.")
                walks[name] = current["verified"]
            else:
                if current["walks"] != walks[name]:
                    raise SystemExit(f"Walk count changed for {name} in {mode}")
                current["node_ns"] = int(elapsed)
                blocks[mode][block].update(current)
            current.clear()
        else:
            data = dict(field.split("=", 1) for field in fields)
            if kind == "verified":
                current["verified"] += 1
                empty.append(int(data["empty_ns"]))
            elif kind == "prepared":
                current["prep_ns"] += int(data["ns"])
                current["reused"] += data["reused"] == "true"
            elif kind == "kernel":
                current["walks"] += 1
                current["kernel_ns"] += int(data["ns"])
                current["walk_ns"] += int(data["total_ns"])
                sizes.append(int(data["buffer_bytes"]))
            elif kind == "native":
                current["walks"] += 1
                current["walk_ns"] += int(data["ns"])
    if not sizes or not empty or current:
        raise SystemExit("Incomplete measurements")
    print("Verified walks", dict(walks))
    print("Empty calls (ns)", sum(empty), "Buffer range (bytes)", min(sizes), max(sizes))
    for mode, samples in blocks.items():
        keys = ("node_ns", "walk_ns", "prep_ns", "kernel_ns", "reused")
        print(mode, "median block totals",
              {k: median(row[k] for row in samples.values()) for k in keys if any(row[k] for row in samples.values())})


root = Path.cwd() / "experiments/blood"
addon = root.parents[1] / "crates/tracedecay-engine-node/tracedecay_engine_node.node"
result = subprocess.run(
    ["node", root / "queries.cjs", addon],
    env={**os.environ, "DYLD_INSERT_LIBRARIES": str(root / "libwalk.dylib")},
    stdout=subprocess.PIPE,
    text=True,
    check=True,
)
summarize(result.stdout.splitlines())
